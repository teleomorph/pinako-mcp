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
  'const BROWSER_LIVE_WINDOW_MS =', 'function _browserIsLive(', 'const _brandKey =',
  'function browserChoices(', 'function selectBrowser(', 'function resolveBrowserData(',
  'function _dropForwarder(', 'async function executeEdit(',
].map(cut).join('\n');

const MIN = 60_000;
// rows: [id, brand, 'local' | 'channel' | 'recent' | 'gone'], oldest first.
function bridge(rows) {
  const now = 10_000_000;
  const cachedData = new Map(), forwarders = new Map(), sent = [];
  let localBrowserId = null;
  rows.forEach(([browserId, browserBrand, how], i) => {
    if (how === 'local') localBrowserId = browserId;
    if (how === 'channel') forwarders.set(browserId, {});
    cachedData.set(browserId, { browserId, browserBrand, updatedAt: now - (how === 'recent' ? MIN : 10 * MIN) + i });
  });
  const deps = {
    cachedData, forwarders, localBrowserId, Date: { now: () => now },
    noDataError: () => ({ content: [{ type: 'text', text: 'NO DATA' }], isError: true }),
    log: () => {}, clearInterval: () => {}, clearTimeout: () => {}, pendingEdits: new Map(),
    _failPendingRelaysFor: () => {}, listConnections: () => [], _normalizeNotesScope: () => {},
    _checkConfirmedByUser: () => null, _checkNoteContentTierAtBridge: () => null,
    dispatchEdit: (op, id) => { sent.push(id); return { ok: true }; },
    dispatchEditViaSse: (op, id) => { sent.push(id); return { ok: true }; },
  };
  const fns = new Function(...Object.keys(deps), `${PARTS}\nreturn { browserChoices, resolveBrowserData, executeEdit, _dropForwarder };`)(...Object.values(deps));
  return {
    ...fns, sent, forwarders,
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
  const b = bridge([['d2', 'Brave', 'channel'], ['d1', 'Chrome', 'local']]);
  assert.equal(b.at('chrome'), 'd1');
  assert.equal(b.at('d2'), 'd2');
  assert.equal(b.at(), `Multiple Pinako browsers are connected: Chrome, Brave. Specify which one with the 'browser' argument (e.g. browser="Chrome"), or call list_browsers. Do not guess.`);
  assert.equal(b.at('Edge'), `Browser 'Edge' is not connected. Connected browsers: Chrome, Brave. Use list_browsers to see them.`);
});

const twins = () => bridge([['p3', 'chrome', 'channel'], ['p2', 'Brave', 'channel'], ['p1', 'Chrome', 'local']]);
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

await check('a leftover of the same browser (a new id) makes no choice, and is not listed', () => {
  const b = bridge([['old', 'Chrome', 'gone'], ['new', 'Chrome', 'local']]);
  assert.equal(b.at('Chrome'), 'new');
  assert.equal(b.at(), 'new');
  assert.equal(b.at('old'), 'old');
  assert.deepEqual(b.browserChoices().map((d) => d.browserId), ['new']);
});

await check('a closed browser that is the only one of its brand still counts', () => {
  const b = bridge([['c', 'Chrome', 'gone'], ['v', 'Brave', 'local']]);
  assert.equal(b.at('Chrome'), 'c');
  assert.match(b.at(), /^Multiple Pinako browsers are connected: Brave, Chrome\./);
  assert.match(bridge([['a', 'Chrome', 'gone'], ['b', 'Chrome', 'gone']]).at('Chrome'), /matches more than one/);
});

await check('a profile that is only reconnecting is not passed over', () => {
  assert.match(bridge([['a', 'Chrome', 'recent'], ['b', 'Chrome', 'local']]).at('Chrome'), /matches more than one/);
  // Quiet for ten minutes, then its channel drops: still a choice.
  const b = bridge([['a', 'Chrome', 'channel'], ['b', 'Chrome', 'local']]);
  b._dropForwarder('a', 'test');
  assert.equal(b.forwarders.has('a'), false);
  assert.match(b.at('Chrome'), /matches more than one/);
});

await check('list_browsers lists the same browsers the rule chooses from', () => {
  assert.match(SRC.slice(SRC.indexOf(`'list_browsers',`)), /const browsers = browserChoices\(\)/);
});

console.log(process.exitCode ? 'browser-choice: FAILED' : `browser-choice: ${passed} passed`);
