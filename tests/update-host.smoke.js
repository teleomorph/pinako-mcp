/**
 * tests/update-host.smoke.js — the Bridge's self-update, as Pinako sees it
 *
 * Standalone: `node tests/update-host.smoke.js`. No browser, no extension: it
 * starts real host.js processes on a scratch port with an isolated data folder
 * and plays the browser over native messaging. The "program" that gets
 * replaced is a temp file, and the release comes from a web server on this
 * computer, signed with a key made for this run.
 *
 * What it pins:
 *   - Updates are quiet by default: a Bridge nobody has told otherwise installs
 *     a newer build by itself.
 *   - Switched off, the switch is respected: Pinako is told a newer Bridge
 *     exists, and nothing is downloaded until it asks.
 *   - Asked, the Bridge downloads, checks, swaps, and says so.
 *   - It does NOT end while an AI app is still asking it things, or while one
 *     request is still being answered; it ends, for the new build, once things
 *     have been quiet.
 *   - A second browser's Bridge (a forwarder) ends for the new build too: the
 *     leader's heartbeat is not work.
 *   - An old Bridge that starts after the swap does not end itself in a loop,
 *     and does not fetch the version it was taken back from by itself.
 *   - A tampered download is refused, the program is untouched, the Bridge lives.
 *   - A Bridge without update keys says nothing and does nothing.
 */

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { makeKeyPair, buildPayload, signPayload } from '../setup/update-release.js';
import { stateNames } from '../update/updater.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOST_JS = path.join(HERE, '..', 'host.js');
const RUNNING = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'package.json'), 'utf8')).version;
const [MAJOR, MINOR, PATCH] = RUNNING.split('.').map(Number);
const NEWER = `${MAJOR}.${MINOR}.${PATCH + 50}`;
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'pinako-update-host-'));
const OLD = Buffer.from('the old program');
const NEW = Buffer.from(`the new program ${NEWER} `.repeat(3000));
const sha = (b) => createHash('sha256').update(b).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// A run from source under a test trust file keeps its notes under the test name.
const STATE_FILE = stateNames({ test: true, line: MAJOR }).state;
const SWITCH_FILE = stateNames({ test: true, line: MAJOR }).switch;

let passed = 0, failed = 0;
function check(label, ok, detail) {
  if (ok) { passed++; console.log(`  \x1b[32m✓\x1b[0m ${label}`); }
  else { failed++; console.log(`  \x1b[31m✗\x1b[0m ${label}${detail !== undefined ? `\n      ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`); }
}

// ── The release server ──────────────────────────────────────────────────────
const key = makeKeyPair();
const srv = { body: NEW, dl: 0 };
const server = http.createServer((req, res) => {
  if (req.url === '/list.json') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(signPayload(buildPayload({
      product: 'pinako-ai-bridge', line: MAJOR, version: NEWER, published: new Date().toISOString(),
      assets: { [`${process.platform}-${process.arch}`]: { url: `${site}/dl/svc`, size: NEW.length, sha256: sha(NEW) } },
    }), key.privatePem, 't1'));
    return;
  }
  if (req.url === '/dl/svc') { srv.dl++; res.writeHead(200, { 'Content-Length': srv.body.length }); res.end(srv.body); return; }
  res.writeHead(404); res.end();
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const site = `http://127.0.0.1:${server.address().port}`;

// ── One Bridge, with its own data folder, port and "program" ────────────────
let nextPort = 37840;
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('PINAKO_')));
const live = new Set();

// `auto`: what the person's switch says before this Bridge starts. false (the
// default here) = they switched automatic updates off; null = they never
// touched it.
function startBridge(name, { trust = true, dataDir, auto = false, port: usePort } = {}) {
  const dir = dataDir || path.join(ROOT, name);
  fs.mkdirSync(dir, { recursive: true });
  if (trust && !dataDir && auto !== null) {
    fs.mkdirSync(path.join(dir, 'Pinako'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'Pinako', SWITCH_FILE), JSON.stringify({ auto, at: Date.now() }));
  }
  const target = path.join(dir, 'svc');
  if (!fs.existsSync(target)) fs.writeFileSync(target, OLD);
  const port = usePort || nextPort++;
  const env = {
    ...baseEnv,
    PINAKO_MCP_PORT: String(port),
    APPDATA: dir, LOCALAPPDATA: dir, HOME: dir, USERPROFILE: dir,
    PINAKO_NO_SHELL_OPEN: '1', PINAKO_EMB_DISABLE: '1', PINAKO_FTS_DISABLE: '1', PINAKO_MIGRATE_DISABLE: '1',
  };
  if (trust) {
    const trustFile = path.join(dir, 'test-trust.json');
    fs.writeFileSync(trustFile, JSON.stringify({
      keys: [{ id: 't1', x: key.x }],
      manifestUrls: [`${site}/list.json`],
      assetPrefix: `${site}/dl/`,
      line: MAJOR,
      targetPath: target,
      skipSelfTest: true,
      // The leader's heartbeat to a forwarder comes several times inside the quiet
      // period. leaveMs (250 in a release) is long enough here for a request to
      // arrive between "restarting" and the end, every time.
      timings: { firstCheckMs: 300, tickMs: 600_000, pollMs: 150, quietMs: 1500, leaveMs: 900, cleanAfterMs: 600_000, sseHeartbeatMs: 200 },
    }));
    env.PINAKO_UPDATE_TEST_TRUST = trustFile;
  }
  const child = spawn(process.execPath, [HOST_JS], { env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  live.add(child);
  const b = { name, dir, target, port, child, messages: [], exit: null };
  let buf = Buffer.alloc(0);
  child.stdout.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 4) {
      const len = buf.readUInt32LE(0);
      if (buf.length < 4 + len) break;
      try { b.messages.push(JSON.parse(buf.subarray(4, 4 + len).toString('utf8'))); } catch (_) {}
      buf = buf.subarray(4 + len);
    }
  });
  // 'close', not 'exit': the last message it wrote is read before it counts as gone.
  child.on('close', (code) => { b.exit = code === null ? 'killed' : code; live.delete(child); });
  b.send = (obj) => {
    const body = Buffer.from(JSON.stringify(obj), 'utf8');
    const head = Buffer.alloc(4); head.writeUInt32LE(body.length, 0);
    child.stdin.write(Buffer.concat([head, body]));
  };
  // The first message of this kind that passes `test`, from `from` on.
  b.waitFor = async (test, ms = 8000, from = 0) => {
    const until = Date.now() + ms;
    for (;;) {
      const i = b.messages.findIndex((m, idx) => idx >= from && test(m));
      if (i !== -1) return b.messages[i];
      if (Date.now() > until || b.exit !== null) return null;
      await sleep(40);
    }
  };
  b.update = (state, ms, from) => b.waitFor((m) => m.type === 'bridgeUpdate' && m.state === state, ms, from);
  b.stop = async () => { if (b.exit === null) { try { child.kill(); } catch (_) {} } for (let i = 0; i < 50 && b.exit === null; i++) await sleep(40); };
  b.log = () => { try { return fs.readFileSync(path.join(dir, 'Pinako', 'pinako-mcp.log'), 'utf8'); } catch (_) { return ''; } };
  b.state = () => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'Pinako', STATE_FILE), 'utf8')); } catch (_) { return {}; } };
  b.sw = () => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'Pinako', SWITCH_FILE), 'utf8')); } catch (_) { return {}; } };
  return b;
}

try {
  // ── 1. Told, not downloaded ───────────────────────────────────────────────
  console.log('\nA newer Bridge exists, and the person switched automatic updates off');
  const a = startBridge('a');
  const first = await a.waitFor((m) => m.type === 'getTree');
  check('the Bridge speaks first with its version', !!first && first.bridgeVersion === RUNNING, first);
  check('and says it can update itself, with nothing known yet',
    !!first && !!first.bridgeUpdate && first.bridgeUpdate.can === true && first.bridgeUpdate.state === 'none' && first.bridgeUpdate.auto === false, first && first.bridgeUpdate);
  const avail = await a.update('available');
  check('Pinako is told a newer version exists', !!avail && avail.version === NEWER && avail.can === true, avail);
  await sleep(1200);   // several of its checks later
  check('nothing was downloaded: the switch is respected', srv.dl === 0 && fs.readFileSync(a.target).equals(OLD), { dl: srv.dl });
  check("HTTPS also trusts the computer's own certificate list (a virus scanner or proxy that re-signs it)",
    /HTTPS also trusts this computer's own certificate list \(\d+ not in Node's own\)/.test(a.log()));

  // ── 2. Asked: download, check, swap. Busy: stay. Quiet: end. ──────────────
  console.log('\nPinako asks for it, while an AI app is busy');
  let pinging = true;
  const pinger = (async () => {
    while (pinging) {
      try { await fetch(`http://127.0.0.1:${a.port}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }); } catch (_) {}
      await sleep(150);
    }
  })();
  a.send({ type: 'bridgeUpdateApply' });
  const installed = await a.update('installed');
  check('the Bridge says the new version is in place', !!installed && installed.version === NEWER, installed);
  check('the new program is where the old one was', fs.readFileSync(a.target).equals(NEW));
  const aside = fs.readdirSync(a.dir).filter((n) => /^svc\.old-\d+$/.test(n));
  check('the old program was renamed aside, not deleted', aside.length === 1 && fs.readFileSync(path.join(a.dir, aside[0])).equals(OLD), aside);
  check('exactly one download', srv.dl === 1, srv.dl);
  await sleep(3500);   // more than twice the quiet period, with the app still asking
  check('the Bridge does not end while an AI app is still asking it things', a.exit === null, a.exit);
  check('and has not said it is restarting', !a.messages.some((m) => m.type === 'bridgeUpdate' && m.state === 'restarting'));
  pinging = false; await pinger;
  const quietFrom = Date.now();
  // Quiet also means the checkout's own host extension (when there is one) has
  // no work queued, which can take some seconds after a start: wait generously.
  const restarting = await a.update('restarting', 40_000);
  for (let i = 0; i < 100 && a.exit === null; i++) await sleep(40);
  check('once things are quiet it tells Pinako and ends cleanly', !!restarting && restarting.version === NEWER && a.exit === 0, { restarting, exit: a.exit });
  check('not before the quiet period was over', Date.now() - quietFrom >= 1300, Date.now() - quietFrom);
  check('the log says why it ended', a.log().includes(`exiting so Bridge ${NEWER} takes over`));

  // ── 3. No restart loop ────────────────────────────────────────────────────
  console.log('\nAn old Bridge starts after the swap');
  const a2 = startBridge('a2', { dataDir: a.dir });
  const hello = await a2.waitFor((m) => m.type === 'getTree');
  check('it does not claim an update is waiting for a restart', !!hello && hello.bridgeUpdate && hello.bridgeUpdate.state !== 'installed', hello && hello.bridgeUpdate);
  await sleep(3500);
  check('and it does not end itself', a2.exit === null, a2.exit);
  check('it notes that this computer was taken back from that version', !!a2.state().skipAuto && a2.state().skipAuto.version === NEWER, a2.state());
  // Switched to automatic, it still does not fetch that version by itself...
  const dlBefore = srv.dl;
  a2.send({ type: 'bridgeUpdateAuto', on: true });
  const offered = await a2.waitFor((m) => m.type === 'bridgeUpdate' && m.auto === true);
  await sleep(1500);
  check('and does not install it again by itself', srv.dl === dlBefore && a2.exit === null, { dl: srv.dl, dlBefore });
  check('so Pinako is told the person\'s press decides it (it then offers "Update now")',
    !!offered && offered.state === 'available' && offered.version === NEWER && offered.manual === true, offered);
  await a2.stop();

  // ── 3b. One request still being answered ──────────────────────────────────
  console.log('\nA request is still being answered when the update goes in');
  const h = startBridge('h', { auto: null });   // installs by itself
  await h.waitFor((m) => m.type === 'getTree');
  // A POST whose body never finishes: the Bridge is in the middle of it.
  const held = http.request({ host: '127.0.0.1', port: h.port, path: '/mcp', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': 1000 } });
  held.on('error', () => {});
  held.write('{"jsonrpc":');
  const hIn = await h.update('installed');
  check('the new version goes in', !!hIn && hIn.version === NEWER, hIn);
  await sleep(3500);   // more than twice the quiet period, and nothing new was asked
  check('the Bridge does not end while one request is still being answered', h.exit === null && !h.messages.some((m) => m.type === 'bridgeUpdate' && m.state === 'restarting'), h.exit);
  held.destroy();
  const hGone = await h.update('restarting', 40_000);
  // "Restarting" is said a moment before the end, so that it gets out. A
  // request that arrives in that moment must not be cut off: the Bridge stays.
  const lateFrom = h.messages.length;
  const late = http.request({ host: '127.0.0.1', port: h.port, path: '/mcp', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': 1000 } });
  late.on('error', () => {});
  late.write('{"jsonrpc":');
  const stayed = await h.waitFor((m) => m.type === 'bridgeUpdate' && m.state === 'installed', 3000, lateFrom);
  check('a request that arrives at the last moment keeps it alive, and Pinako is told it stayed', !!stayed && h.exit === null, { stayed, exit: h.exit });
  check('the log says so', h.log().includes('a request arrived at the last moment'));
  const againFrom = h.messages.length;
  late.destroy();
  const again = await h.update('restarting', 40_000, againFrom);
  check('and it tries again when things are quiet', !!again, again);
  for (let i = 0; i < 100 && h.exit === null; i++) await sleep(40);
  check('it ends once that request is over', !!hGone && h.exit === 0, { hGone, exit: h.exit });

  // ── 3c. A second browser's Bridge ─────────────────────────────────────────
  // It cannot bind the port, so it forwards to the first, which keeps sending
  // it a heartbeat. A heartbeat is not work: the forwarder must still find its
  // quiet moment. (The first one is kept busy, so it stays and keeps sending.)
  console.log('\nA second browser\'s Bridge, while the first stays busy');
  const lead = startBridge('lead');
  await lead.waitFor((m) => m.type === 'getTree');
  const fwd = startBridge('fwd', { dataDir: lead.dir, port: lead.port });
  await fwd.waitFor((m) => m.type === 'getTree');
  fwd.send({ type: 'treeResponse', browserId: 'second-browser-0001', browserBrand: 'Second', userTier: 4, userId: '',
    data: { tree: [{ id: 'w1', type: 'window', title: 'w', children: [] }], libraries: [], globalNotes: [], bookmarks: [], libraryGroups: [], libraryPanelOrder: [], docs: [] } });
  for (let i = 0; i < 100 && !fwd.log().includes('SSE channel open.'); i++) await sleep(50);
  check('the second Bridge is listening to the first', fwd.log().includes('SSE channel open.'));
  let busy = true;
  const busyLoop = (async () => {
    while (busy) {
      try { await fetch(`http://127.0.0.1:${lead.port}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }); } catch (_) {}
      await sleep(150);
    }
  })();
  fwd.send({ type: 'bridgeUpdateApply' });
  const fIn = await fwd.update('installed');
  check('the second Bridge installs the new version', !!fIn && fIn.version === NEWER, fIn);
  const fGone = await fwd.update('restarting', 15_000);
  for (let i = 0; i < 100 && fwd.exit === null; i++) await sleep(40);
  check('and ends for it, heartbeats or not', !!fGone && fwd.exit === 0, { fGone, exit: fwd.exit });
  check('while the busy first Bridge stays', lead.exit === null, lead.exit);
  busy = false; await busyLoop;
  await lead.stop();

  // ── 3d. An AI app that only pings ─────────────────────────────────────────
  // Some AI apps send a bare `ping` on a timer to keep the connection warm
  // (Hermes every 180 s by default, settable down to 5 s). That is not work:
  // the Bridge must still find its quiet moment, here with a ping every 150 ms.
  console.log('\nAn AI app that only pings, alone and in a batch');
  const pg = startBridge('pg', { auto: null });   // installs by itself
  await pg.waitFor((m) => m.type === 'getTree');
  let pingOn = true;
  let pings = 0;
  const pingLoop = (async () => {
    for (let i = 0; pingOn; i++) {
      const body = i % 2 ? '[{"jsonrpc":"2.0","id":1,"method":"ping"},{"jsonrpc":"2.0","id":2,"method":"ping"}]' : '{"jsonrpc":"2.0","id":1,"method":"ping"}';
      try { await fetch(`http://127.0.0.1:${pg.port}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body }); pings++; } catch (_) {}
      await sleep(150);
    }
  })();
  const pgIn = await pg.update('installed');
  check('the new version goes in', !!pgIn && pgIn.version === NEWER, pgIn);
  const pgGone = await pg.update('restarting', 15_000);
  for (let i = 0; i < 100 && pg.exit === null; i++) await sleep(40);
  check('it ends for the new build, pings or not', !!pgGone && pg.exit === 0 && pings > 10, { pgGone, exit: pg.exit, pings });
  pingOn = false; await pingLoop;

  // ── 4. A tampered download ────────────────────────────────────────────────
  console.log('\nThe download was tampered with');
  srv.body = Buffer.from(NEW); srv.body[7] ^= 1;
  const t = startBridge('t');
  await t.update('available');
  t.send({ type: 'bridgeUpdateApply' });
  const failedMsg = await t.update('failed');
  check('the Bridge says it was refused, and why', !!failedMsg && failedMsg.code === 'HASH_MISMATCH', failedMsg);
  check('the program is untouched', fs.readFileSync(t.target).equals(OLD));
  check('nothing is left beside it', fs.readdirSync(t.dir).filter((n) => n.startsWith('svc')).join() === 'svc', fs.readdirSync(t.dir));
  await sleep(2500);
  check('the Bridge keeps running', t.exit === null, t.exit);
  check('the log says the Bridge is unchanged', t.log().includes('The Bridge on this computer is unchanged'));
  await t.stop();
  srv.body = NEW;

  // ── 5. Quiet by default, and the switch ───────────────────────────────────
  console.log('\nNobody touched the switch');
  const before = srv.dl;
  const u = startBridge('u', { auto: null });
  const uFirst = await u.waitFor((m) => m.type === 'getTree');
  check('the Bridge says updates are automatic', !!uFirst && !!uFirst.bridgeUpdate && uFirst.bridgeUpdate.auto === true, uFirst && uFirst.bridgeUpdate);
  const auto = await u.update('installed');
  check('it installs by itself, asked by nobody', !!auto && auto.version === NEWER && srv.dl === before + 1 && fs.readFileSync(u.target).equals(NEW), auto);
  u.send({ type: 'bridgeUpdateAuto', on: false });
  const off = await u.waitFor((m) => m.type === 'bridgeUpdate' && m.auto === false);
  check('switched off: kept for this computer, in its own file, and Pinako is told', !!off && u.sw().auto === false && u.state().auto === undefined, { off, sw: u.sw(), state: u.state() });
  await u.stop();

  console.log('\nSwitched back on');
  const w = startBridge('w');   // starts switched off
  await w.update('available');
  const wBefore = srv.dl;
  w.send({ type: 'bridgeUpdateAuto', on: true });
  const on = await w.update('installed');
  check('it installs without being asked again', !!on && on.version === NEWER && srv.dl === wBefore + 1 && fs.readFileSync(w.target).equals(NEW), on);
  check('the choice is kept for this computer', w.sw().auto === true, w.sw());
  await w.stop();

  // ── 6. No keys: off ───────────────────────────────────────────────────────
  console.log('\nA Bridge with no update keys');
  const n = startBridge('n', { trust: false });
  const plain = await n.waitFor((m) => m.type === 'getTree', 30000);   // (a program's start on a busy computer)
  check('says nothing about updating', !!plain && plain.bridgeUpdate === undefined, plain);
  const at = n.messages.length;
  n.send({ type: 'bridgeUpdateApply' });
  const cannot = await n.waitFor((m) => m.type === 'bridgeUpdate', 4000, at);
  check('asked anyway, it says it cannot', !!cannot && cannot.can === false && cannot.state === 'none', cannot);
  // The host may not need its data folder. Check the whole scratch profile on every platform.
  const files = fs.readdirSync(n.dir, { recursive: true });
  check('and touches nothing', fs.readFileSync(n.target).equals(OLD) && !files.some((f) => path.basename(f).startsWith('bridge-update')));
  await n.stop();

  // ── 7. --diag names the version and the trust ─────────────────────────────
  console.log('\n--diag');
  const diag = (env) => spawnSync(process.execPath, [HOST_JS, '--diag'], { env: { ...baseEnv, APPDATA: ROOT, ...env }, encoding: 'utf8', timeout: 60_000 }).stdout.split(/\r?\n/);
  const d1 = diag({});
  check('says the version', d1.includes(`version: ${RUNNING}`), d1);
  check('says it trusts the built-in keys, and which line', d1.includes('update-trust: production (line 1)'), d1);
  const d2 = diag({ PINAKO_UPDATE_TEST_TRUST: path.join(a.dir, 'test-trust.json') });
  check('a test trust says so', d2.includes('update-trust: TEST'), d2);
  // A PACKAGED program never reads that file: nothing outside a released build
  // can change what it trusts. (process.pkg is what a packaged build has.)
  const preload = path.join(ROOT, 'as-packaged.mjs');
  fs.writeFileSync(preload, 'process.pkg = { entrypoint: "x" };\n');
  const d3 = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, HOST_JS, '--diag'],
    { env: { ...baseEnv, APPDATA: ROOT, PINAKO_UPDATE_TEST_TRUST: path.join(a.dir, 'test-trust.json') }, encoding: 'utf8', timeout: 60_000 }).stdout.split(/\r?\n/);
  check('a packaged build ignores the test trust file', d3.includes('packaged: yes') && d3.includes('update-trust: production (line 1)') && !d3.includes('update-trust: TEST'), d3);
} finally {
  for (const c of live) { try { c.kill(); } catch (_) {} }
  await new Promise((r) => server.close(r));
  await sleep(300);
  // Temp folder of this run only; nothing in it is linked anywhere.
  try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch (_) {}
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
