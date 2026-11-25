// Which browser a tool call lands in (host.js resolveBrowserData, executeEdit,
// list_browsers). Run with: node tests/browser-choice.smoke.js (from pinako-mcp/)
//
// A `browser` argument that is a brand two browsers share used to take the first
// cached one, so an edit could land in the wrong profile. The rule and the
// sentences are the hosted connector's. host.js has load-time side effects, so
// the functions are cut out of it and run as shipped. No Bridge, no browser.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HOST_JS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'host.js');
const SRC = fs.readFileSync(HOST_JS, 'utf8').replace(/\r\n/g, '\n');

// One top-level declaration, to its closing line.
function cut(head) {
  const start = SRC.indexOf('\n' + head) + 1;
  if (start < 1) { console.error(`FAIL: host.js lacks: ${head}`); process.exit(1); }
  const firstLine = SRC.slice(start, SRC.indexOf('\n', start));
  if (firstLine.endsWith(';')) return firstLine;
  return SRC.slice(start, SRC.indexOf('\n}\n', start) + 3);
}
const PARTS = [
  'const _brandKey =', 'function browserChoices(', 'function selectBrowser(',
  'function resolveBrowserData(', 'async function executeEdit(', 'function _registerHello(',
].map(cut).join('\n');

// rows: [id, brand, connection], oldest first. A connection is 'local' (our own
// browser) or a forwarder's token; 'closed ...' is a forwarder whose channel is gone.
function bridge(rows) {
  const cachedData = new Map(), forwarders = new Map(), sent = [];
  let localBrowserId = null;
  rows.forEach(([browserId, browserBrand, how], i) => {
    const local = how === 'local';
    if (local) localBrowserId = browserId;
    else if (!how.startsWith('closed')) forwarders.set(browserId, {});
    cachedData.set(browserId, { browserId, browserBrand, updatedAt: 1000 + i, ...(local ? { local } : { forwarderToken: how }) });
  });
  const deps = {
    cachedData, forwarders, localBrowserId, helloConnections: new Map(),
    noDataError: () => ({ content: [{ type: 'text', text: 'NO DATA' }], isError: true }),
    log: () => {}, listConnections: () => [], _normalizeNotesScope: () => {},
    _checkConfirmedByUser: () => null, _checkNoteContentTierAtBridge: () => null,
    dispatchEdit: (op, id) => { sent.push(id); return { ok: true }; },
    dispatchEditViaSse: (op, id) => { sent.push(id); return { ok: true }; },
  };
  const fns = new Function(...Object.keys(deps), `${PARTS}\nreturn { browserChoices, resolveBrowserData, executeEdit, _registerHello };`)(...Object.values(deps));
  return {
    ...fns, sent,
    at: (arg) => { const r = fns.resolveBrowserData(arg); return r.data ? r.data.browserId : r.error.content[0].text; },
  };
}

let passed = 0;
async function check(name, fn) {
  try { await fn(); passed++; console.log(`  ok  ${name}`); }
  catch (e) { process.exitCode = 1; console.error(`FAIL  ${name}\n${e.message}`); }
}

await check('nothing connected', () => assert.equal(bridge([]).at('Chrome'), 'NO DATA'));

await check('one browser: no argument, blank, brand in any case, id', () => {
  const b = bridge([['solo', 'Brave', 'local']]);
  for (const arg of [undefined, null, '', '  ', ' brave ', 'solo']) assert.equal(b.at(arg), 'solo');
  assert.equal(b.at('SOLO'), `Browser 'SOLO' is not connected. Connected browsers: Brave. Use list_browsers to see them.`);
});

await check('two brands: each brand works; no argument asks; a name nobody has says so', () => {
  const b = bridge([['d2', 'Brave', 't2'], ['d1', 'Chrome', 'local']]);
  assert.equal(b.at('chrome'), 'd1');
  assert.equal(b.at('d2'), 'd2');
  assert.equal(b.at(), `Multiple Pinako browsers are connected: Chrome, Brave. Specify which one with the 'browser' argument (e.g. browser="Chrome"), or call list_browsers. Do not guess.`);
  assert.equal(b.at('Edge'), `Browser 'Edge' is not connected. Connected browsers: Chrome, Brave. Use list_browsers to see them.`);
});

const twins = () => bridge([['p3', 'chrome', 't3'], ['p2', 'Brave', 't2'], ['p1', 'Chrome', 'local']]);
await check('a brand two browsers share is asked, with the ids; an id and the other brand still work', () => {
  const b = twins();
  assert.equal(b.at('CHROME'), `Browser 'CHROME' matches more than one connected Pinako browser: Chrome (browserId p1), chrome (browserId p3). Call list_browsers, ask the user which one, then pass its browserId as the 'browser' argument. Do not guess.`);
  assert.equal(b.at('p3'), 'p3');
  assert.equal(b.at('Brave'), 'p2');
  assert.equal(b.at(), `Multiple Pinako browsers are connected: Chrome (browserId p1), Brave, chrome (browserId p3). Specify which one with the 'browser' argument (e.g. browser="p1"), or call list_browsers. Do not guess.`);
});

await check('an edit by a shared brand is sent nowhere; by id it goes to that browser', async () => {
  const b = twins();
  const r = await b.executeEdit({ type: 'set_title' }, 'Chrome');
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'BROWSER_NOT_FOUND');
  assert.deepEqual(b.sent, []);
  assert.equal((await b.executeEdit({ type: 'set_title' }, 'p3')).ok, true);
  assert.deepEqual(b.sent, ['p3']);
});

await check('a closed profile is not passed over: the other profile of its brand is never picked for it', async () => {
  const b = bridge([['a', 'Chrome', 'closed'], ['b', 'Chrome', 'local']]);
  assert.match(b.at('Chrome'), /matches more than one/);
  assert.match(b.at(), /^Multiple Pinako browsers are connected/);
  assert.equal((await b.executeEdit({ type: 'set_title' }, 'Chrome')).ok, false);
  assert.equal((await b.executeEdit({ type: 'set_title' })).ok, false);
  assert.deepEqual(b.sent, []);
  assert.equal(bridge([['c', 'Chrome', 'closed'], ['v', 'Brave', 'local']]).at('Chrome'), 'c');
});

await check('a leftover of the same browser (its connection has a newer id) makes no choice, and is not listed', () => {
  for (const how of ['local', 't1']) {
    const b = bridge([['old', 'Chrome', how], ['new', 'Chrome', how]]);
    assert.equal(b.at('Chrome'), 'new');
    assert.equal(b.at(), 'new');
    assert.equal(b.at('old'), 'old');
    assert.deepEqual(b.browserChoices().map((d) => d.browserId), ['new']);
  }
});

await check('a connection that stops sharing tabs takes the data of its older ids with it, and nobody else\'s', () => {
  for (const how of ['local', 't1']) {
    const b = bridge([['other', 'Chrome', 't9'], ['old', 'Chrome', how], ['new', 'Chrome', how]]);
    b._registerHello({ browserId: 'new', browserBrand: 'Chrome', tabs: false }, how === 'local' ? null : how, how === 'local');
    assert.equal(b.at('Chrome'), 'other');
    assert.match(b.at('old'), /is not connected/);
  }
});

await check('list_browsers lists the same browsers the rule chooses from', () => {
  assert.match(SRC.slice(SRC.indexOf(`'list_browsers',`)), /const browsers = browserChoices\(\)/);
});

console.log(process.exitCode ? 'browser-choice: FAILED' : `browser-choice: ${passed} passed`);
