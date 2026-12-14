// Live test of the AI Bridge self-update with PACKAGED test builds.
// Plays the browser: starts the test build with piped stdio and speaks Chrome's
// native-messaging framing (4-byte LE length + JSON). No browser, no extension.
//
// First make the test builds, keys and signed list with prepare.mjs (beside
// this file), then:
//   LIVE_WORK=<that folder> PLATFORM_KEY=linux-x64 node tests/live-update/driver.mjs [caseName ...]
// No names = all cases. Writes results-<time>.json into LIVE_WORK and exits 1
// if any case failed.
//
// Settings (environment):
//   LIVE_WORK     the folder prepare.mjs filled (keys, builds/, served/). Default: <tmp>/pinako-live-update
//   PLATFORM_KEY  win32-x64 (default), linux-x64 or linux-arm64
//   BUILD_SET     use builds-<set>/ and served-<set>/ in LIVE_WORK instead of builds/ and served/
//   THROWAWAY     where the case folders go. Default: <tmp>/pinako-live-update-cases. On WSL, a Linux
//                 folder (/tmp/...), never /mnt/c: a rename there does not behave as on a Linux disk.
//
// Safety: every Bridge gets APPDATA/LOCALAPPDATA/USERPROFILE/HOME pointed at its
// own case folder under the throwaway folder (host.js derives its log, token,
// update notes and lock from those, not from PINAKO_APP_DIR, which is set
// anyway), PINAKO_MCP_PORT=37611 and PINAKO_SESSION_ROOTS={}. Only processes
// this script spawned are stopped, by their own handle. Nothing is deleted.
// TEST BUILDS ONLY: a test build trusts test keys and a 127.0.0.1 address.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.join(HERE, '..', '..');
const { buildPayload, signPayload } = await import(pathToFileURL(path.join(REPO, 'setup', 'update-release.js')).href);

const WORK = path.resolve(process.env.LIVE_WORK || path.join(os.tmpdir(), 'pinako-live-update'));
const THROWAWAY = process.env.THROWAWAY || path.join(os.tmpdir(), 'pinako-live-update-cases');
const KEY = process.env.PLATFORM_KEY || 'win32-x64';
const WIN = KEY.startsWith('win32');
const EXT = WIN ? '.exe' : '';
const SET = process.env.BUILD_SET || '';
const BUILDS = path.join(WORK, SET ? `builds-${SET}` : 'builds');
const SERVED = path.join(WORK, SET ? `served-${SET}` : 'served');
const OLD_EXE = path.join(BUILDS, `pinako-mcp-service-1.3.90${EXT}`);
const NEW_EXE = path.join(SERVED, 'v1.3.91', `pinako-mcp-service-${KEY}${EXT}`);
const UNSIGNED_EXE = path.join(BUILDS, 'unsigned-1.3.91.exe');
const SIGNED_LIST_91 = fs.readFileSync(path.join(SERVED, 'list-1.3.91.json'));
const KEY_T1 = fs.readFileSync(path.join(WORK, 'test-key-t1.pem'), 'utf8');
const KEY_STRANGER = fs.readFileSync(path.join(WORK, 'untrusted-key.pem'), 'utf8');
const BRIDGE_PORT = 37611;
const SERVER_PORT = 37612;
const SITE = `http://127.0.0.1:${SERVER_PORT}`;
const NEW_URL_PATH = `/dl/v1.3.91/pinako-mcp-service-${KEY}${EXT}`;

const NEW_BYTES = fs.readFileSync(NEW_EXE);
const sha = (b) => createHash('sha256').update(b).digest('hex');
const NEW_SHA = sha(NEW_BYTES);
const OLD_SHA = sha(fs.readFileSync(OLD_EXE));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const T0 = Date.now();
const stamp = () => ({ t: Date.now() - T0, at: new Date().toISOString() });

function shaFile(file) {
  return new Promise((resolve) => {
    const h = createHash('sha256');
    const s = fs.createReadStream(file);
    s.on('error', () => resolve(null));
    s.on('data', (c) => h.update(c));
    s.on('end', () => resolve(h.digest('hex')));
  });
}

// ── The release server ──────────────────────────────────────────────────────
const srv = {
  list: SIGNED_LIST_91,
  // path -> { body, mode: 'length' | 'chunked' | 'throttled' | 'redirect', location }
  routes: new Map([[NEW_URL_PATH, { body: NEW_BYTES, mode: 'throttled' }]]),
  requests: [],
};
const server = http.createServer(async (req, res) => {
  srv.requests.push({ ...stamp(), method: req.method, url: req.url, ua: req.headers['user-agent'] || '' });
  if (req.url === '/list.json') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(srv.list);
    return;
  }
  const r = srv.routes.get(req.url);
  if (!r) { res.writeHead(404); res.end(); return; }
  if (r.mode === 'redirect') { res.writeHead(302, { Location: r.location }); res.end(); return; }
  if (r.mode === 'chunked') {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });   // no Content-Length
    for (let i = 0; i < r.body.length; i += 4 * 1024 * 1024) res.write(r.body.subarray(i, i + 4 * 1024 * 1024));
    res.end();
    return;
  }
  res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': r.body.length });
  if (r.mode === 'throttled') {
    // ~1 MB every 40 ms, so the download lasts a few seconds and shows progress.
    for (let i = 0; i < r.body.length; i += 1024 * 1024) {
      if (res.destroyed) return;
      res.write(r.body.subarray(i, i + 1024 * 1024));
      await sleep(40);
    }
    res.end();
    return;
  }
  res.end(r.body);
});
await new Promise((r) => server.listen(SERVER_PORT, '127.0.0.1', r));
const downloads = (since = 0) => srv.requests.filter((q) => q.t >= since && q.url.startsWith('/dl/'));
const listFetches = (since = 0) => srv.requests.filter((q) => q.t >= since && q.url === '/list.json');

// Lists made here, for the refusal cases.
function signed(payloadOverrides, { key = KEY_T1, keyId = 't1' } = {}) {
  const payload = buildPayload({
    product: 'pinako-ai-bridge', line: 1, version: '1.3.91', published: new Date().toISOString(),
    assets: { [KEY]: { url: `${SITE}${NEW_URL_PATH}`, size: NEW_BYTES.length, sha256: NEW_SHA } },
    ...payloadOverrides,
  });
  return Buffer.from(signPayload(payload, key, keyId), 'utf8');
}
function tamperedAfterSigning() {
  const env = JSON.parse(SIGNED_LIST_91.toString('utf8'));
  const p = JSON.parse(Buffer.from(env.signed, 'base64').toString('utf8'));
  p.assets[KEY].url = `${SITE}/dl/evil.exe`;   // what an attacker would change
  env.signed = Buffer.from(JSON.stringify(p), 'utf8').toString('base64');
  return Buffer.from(JSON.stringify(env), 'utf8');
}

// ── A Bridge ────────────────────────────────────────────────────────────────
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('PINAKO_')));
let live = new Set();

function caseDirs(name) {
  const root = path.join(THROWAWAY, process.env.RUN_TAG || 'run1', name);
  // Where the installers put the program, and where host.js keeps its log and update notes, per platform.
  const pinako = WIN ? path.join(root, 'Pinako') : path.join(root, '.local', 'share', 'pinako');
  return { root, pinako, exe: path.join(pinako, `pinako-mcp-service${EXT}`), log: path.join(pinako, 'pinako-mcp.log'), state: path.join(pinako, 'bridge-update-test-1.json'), switch: path.join(pinako, 'bridge-update-test-1.switch.json') };
}

function install(dirs) {
  if (fs.existsSync(dirs.root)) throw new Error(`${dirs.root} exists already: use a fresh case name`);
  fs.mkdirSync(dirs.pinako, { recursive: true });
  fs.copyFileSync(OLD_EXE, dirs.exe);
  if (!WIN) fs.chmodSync(dirs.exe, 0o755);
}

async function portFree() {
  for (let i = 0; i < 100; i++) {
    const busy = await new Promise((resolve) => {
      const s = http.get({ host: '127.0.0.1', port: BRIDGE_PORT, path: '/', timeout: 500 }, (res) => { res.resume(); resolve(true); });
      s.on('error', () => resolve(false));
      s.on('timeout', () => { s.destroy(); resolve(true); });
    });
    if (!busy) return true;
    await sleep(200);
  }
  return false;
}

async function httpAnswers() {
  return await new Promise((resolve) => {
    const s = http.get({ host: '127.0.0.1', port: BRIDGE_PORT, path: '/', timeout: 3000 }, (res) => { res.resume(); resolve(res.statusCode); });
    s.on('error', (e) => resolve(`error ${e.code}`));
    s.on('timeout', () => { s.destroy(); resolve('timeout'); });
  });
}

function startBridge(dirs, label) {
  const env = {
    ...baseEnv,
    APPDATA: dirs.root, LOCALAPPDATA: dirs.root, USERPROFILE: dirs.root, HOME: dirs.root,
    PINAKO_APP_DIR: dirs.pinako,
    PINAKO_MCP_PORT: String(BRIDGE_PORT),
    PINAKO_SESSION_ROOTS: '{}',
  };
  const child = spawn(dirs.exe, [], { env, cwd: dirs.root, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  live.add(child);
  const b = { label, pid: child.pid, child, messages: [], exit: null, exitAt: null, startedAt: stamp(), stderr: '' };
  let buf = Buffer.alloc(0);
  child.stdout.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 4) {
      const len = buf.readUInt32LE(0);
      if (buf.length < 4 + len) break;
      let m = null;
      try { m = JSON.parse(buf.subarray(4, 4 + len).toString('utf8')); } catch (_) { m = { unparsed: true }; }
      b.messages.push({ ...stamp(), m });
      buf = buf.subarray(4 + len);
    }
  });
  child.stderr.on('data', (c) => { b.stderr += c.toString('utf8'); });
  child.stdin.on('error', () => {});
  child.on('close', (code, signal) => { b.exit = code === null ? `signal ${signal}` : code; b.exitAt = stamp(); live.delete(child); });
  b.send = (obj) => {
    const body = Buffer.from(JSON.stringify(obj), 'utf8');
    const head = Buffer.alloc(4); head.writeUInt32LE(body.length, 0);
    child.stdin.write(Buffer.concat([head, body]));
    b.messages.push({ ...stamp(), sent: obj });
  };
  b.waitFor = async (test, ms = 15000, from = 0) => {
    const until = Date.now() + ms;
    for (;;) {
      const hit = b.messages.slice(from).find((e) => e.m && test(e.m));
      if (hit) return hit;
      if (Date.now() > until || b.exit !== null) return null;
      await sleep(50);
    }
  };
  b.update = (state, ms, from) => b.waitFor((m) => m.type === 'bridgeUpdate' && m.state === state, ms, from);
  b.updates = () => b.messages.filter((e) => e.m && (e.m.type === 'bridgeUpdate' || e.m.type === 'getTree')).map((e) => ({ t: e.t, at: e.at, ...(e.m.type === 'getTree' ? { type: 'getTree', bridgeVersion: e.m.bridgeVersion, bridgeUpdate: e.m.bridgeUpdate } : e.m) }));
  // Graceful first (close stdin, as the browser does), then the process handle.
  b.stop = async () => {
    if (b.exit !== null) return;
    try { child.stdin.end(); } catch (_) {}
    for (let i = 0; i < 60 && b.exit === null; i++) await sleep(50);
    if (b.exit === null) { try { child.kill(); } catch (_) {} b.killed = true; }
    for (let i = 0; i < 100 && b.exit === null; i++) await sleep(50);
  };
  return b;
}

const readLog = (dirs) => { try { return fs.readFileSync(dirs.log, 'utf8'); } catch (_) { return ''; } };
const updateLogLines = (dirs) => readLog(dirs).split(/\r?\n/).filter((l) => /\[update\]|exiting so Bridge|update-trust|TEST BUILD/.test(l));
const readState = (dirs) => { try { return JSON.parse(fs.readFileSync(dirs.state, 'utf8')); } catch (_) { return null; } };
const readSwitch = (dirs) => { try { return JSON.parse(fs.readFileSync(dirs.switch, 'utf8')); } catch (_) { return null; } };
const listing = (dir) => { try { return fs.readdirSync(dir).map((n) => { const st = fs.statSync(path.join(dir, n)); return `${n}${st.isDirectory() ? '/' : ` (${st.size})`}`; }); } catch (_) { return []; } };
const strays = (dirs) => fs.readdirSync(dirs.pinako).filter((n) => /\.new-|\.old-/.test(n));

// ── Cases ───────────────────────────────────────────────────────────────────
const results = [];
function record(name, title, checks, evidence) {
  const pass = checks.every((c) => c.ok);
  results.push({ name, title, pass, checks, evidence });
  console.log(`\n=== ${name}: ${pass ? 'PASS' : 'FAIL'} — ${title}`);
  for (const c of checks) console.log(`  ${c.ok ? 'ok  ' : 'FAIL'} ${c.label}${c.ok ? '' : `  ${JSON.stringify(c.detail)}`}`);
}
const C = (label, ok, detail) => ({ label, ok: !!ok, detail });

async function caseNormal() {
  const name = 'case1-normal';
  const d = caseDirs(name); install(d);
  srv.list = SIGNED_LIST_91;
  srv.routes.set(NEW_URL_PATH, { body: NEW_BYTES, mode: 'throttled' });
  await portFree();
  const since = stamp().t;
  const shaBefore = await shaFile(d.exe);
  const a = startBridge(d, 'old 1.3.90');
  const hello = await a.waitFor((m) => m.type === 'getTree');
  const restarting = await a.update('restarting', 90_000);
  for (let i = 0; i < 100 && a.exit === null; i++) await sleep(50);
  const shaAfter = await shaFile(d.exe);
  const dirAfterSwap = listing(d.pinako);
  const stateAfterSwap = readState(d);
  const states = a.updates().filter((u) => u.type === 'bridgeUpdate').map((u) => u.state);
  const firstIdx = (s) => states.indexOf(s);
  // Started again from the SAME path: the new build.
  await portFree();
  const b = startBridge(d, 'restarted (should be 1.3.91)');
  const hello2 = await b.waitFor((m) => m.type === 'getTree');
  await sleep(12_000);   // past cleanAfterMs (8 s): the copy renamed aside should go
  const dirLater = listing(d.pinako);
  const alive2 = b.exit === null;
  const http2 = await httpAnswers();
  await b.stop();
  const dl = downloads(since);
  record(name, 'Normal update: old build finds, downloads, verifies, swaps, restarts; restarted build is 1.3.91', [
    C('old build said hello as 1.3.90, can update, auto on', hello && hello.m.bridgeVersion === '1.3.90' && hello.m.bridgeUpdate && hello.m.bridgeUpdate.can === true && hello.m.bridgeUpdate.auto === true, hello && hello.m),
    C('saw available -> downloading -> verifying -> installed -> restarting, in order',
      firstIdx('available') !== -1 && firstIdx('available') < firstIdx('downloading') && firstIdx('downloading') < firstIdx('verifying') && firstIdx('verifying') < firstIdx('installed') && firstIdx('installed') < firstIdx('restarting'), states),
    C('downloading carried rising progress', (() => { const p = a.updates().filter((u) => u.state === 'downloading').map((u) => u.progress); return p.length >= 2 && p.every((x, i) => i === 0 || x >= p[i - 1]); })(), a.updates().filter((u) => u.state === 'downloading').map((u) => u.progress)),
    C('exactly one download', dl.length === 1, dl),
    C('old process exited 0 after restarting', a.exit === 0, a.exit),
    C('file on disk changed from old SHA to new SHA', shaBefore === OLD_SHA && shaAfter === NEW_SHA, { shaBefore, shaAfter }),
    C('restarted from same path reports 1.3.91', hello2 && hello2.m.bridgeVersion === '1.3.91', hello2 && hello2.m),
    C('restarted build: update state none (up to date)', hello2 && hello2.m.bridgeUpdate && hello2.m.bridgeUpdate.state === 'none', hello2 && hello2.m.bridgeUpdate),
    C('restarted build stayed up and answered HTTP', alive2 && typeof http2 === 'number', { alive2, http2 }),
    C('no .new-* left; .old-* gone after cleanAfterMs', !dirLater.some((n) => /\.new-|\.old-/.test(n)), dirLater),
  ], {
    shaBefore, shaAfter, oldPid: a.pid, newPid: b.pid, oldExit: a.exit, oldExitAt: a.exitAt, newExit: b.exit, killedNew: !!b.killed,
    messagesOld: a.updates(), messagesNew: b.updates(), restarting: restarting && restarting.m,
    dirAfterSwap, dirLater, stateAfterSwap, stateEnd: readState(d), requests: srv.requests.filter((q) => q.t >= since),
    log: updateLogLines(d), stderrOld: a.stderr.slice(-2000), stderrNew: b.stderr.slice(-2000), files: listing(d.pinako),
  });
}

async function caseSwitchOff() {
  const name = 'case2-switch-off';
  const d = caseDirs(name); install(d);
  srv.list = SIGNED_LIST_91;
  srv.routes.set(NEW_URL_PATH, { body: NEW_BYTES, mode: 'throttled' });
  await portFree();
  const since = stamp().t;
  const a = startBridge(d, 'old 1.3.90, switch off');
  const hello = await a.waitFor((m) => m.type === 'getTree');
  a.send({ type: 'bridgeUpdateAuto', on: false });
  const offMsg = await a.waitFor((m) => m.type === 'bridgeUpdate' && m.auto === false);
  const avail = await a.update('available', 20_000);
  await sleep(9000);   // three more ticks
  const dlBeforeApply = downloads(since).length;
  const shaHeld = await shaFile(d.exe);
  const listsBeforeApply = listFetches(since).length;
  const statesBeforeApply = a.updates().filter((u) => u.type === 'bridgeUpdate').map((u) => u.state);
  const at = a.messages.length;
  a.send({ type: 'bridgeUpdateApply' });
  const installed = await a.update('installed', 60_000, at);
  const restarting = await a.update('restarting', 60_000, at);
  for (let i = 0; i < 100 && a.exit === null; i++) await sleep(50);
  const shaAfter = await shaFile(d.exe);
  await a.stop();
  record(name, 'Switch off: newer build only announced; installs only after bridgeUpdateApply', [
    C('switch off acknowledged (bridgeUpdate auto:false)', !!offMsg, a.updates()),
    C('newer build announced as available 1.3.91', avail && avail.m.version === '1.3.91', avail && avail.m),
    C('nothing downloaded before Apply, over several checks', dlBeforeApply === 0 && listsBeforeApply >= 2, { dlBeforeApply, listsBeforeApply }),
    C('program unchanged before Apply', shaHeld === OLD_SHA, shaHeld),
    C('never reached downloading before Apply', !statesBeforeApply.includes('downloading'), statesBeforeApply),
    C('after Apply: installed 1.3.91', installed && installed.m.version === '1.3.91', installed && installed.m),
    C('then restarting and exit 0', restarting && a.exit === 0, { restarting: restarting && restarting.m, exit: a.exit }),
    C('file now the new build', shaAfter === NEW_SHA, shaAfter),
    C('switch kept in bridge-update-test-1.switch.json (auto:false), not in the notes', readSwitch(d) && readSwitch(d).auto === false && !(readState(d) && 'auto' in readState(d)), { sw: readSwitch(d), state: readState(d) }),
  ], { pid: a.pid, messages: a.updates(), requests: srv.requests.filter((q) => q.t >= since), log: updateLogLines(d), state: readState(d), files: listing(d.pinako), shaAfter });
}

async function caseTampered(variant) {
  const name = `case3-tampered-${variant}`;
  const d = caseDirs(name); install(d);
  srv.list = SIGNED_LIST_91;
  let body, mode, expect;
  if (variant === 'flipped') { body = Buffer.from(NEW_BYTES); body[body.length >> 1] ^= 0x01; mode = 'length'; expect = 'HASH_MISMATCH'; }
  if (variant === 'truncated-length') { body = NEW_BYTES.subarray(0, NEW_BYTES.length - 4096); mode = 'length'; expect = 'SIZE_MISMATCH'; }
  if (variant === 'truncated-chunked') { body = NEW_BYTES.subarray(0, NEW_BYTES.length - 4096); mode = 'chunked'; expect = 'SIZE_MISMATCH'; }
  srv.routes.set(NEW_URL_PATH, { body, mode });
  await portFree();
  const since = stamp().t;
  const a = startBridge(d, `old 1.3.90, ${variant}`);
  const hello = await a.waitFor((m) => m.type === 'getTree');
  // The first automatic failure is quiet (owner 2026-12-12: the notice from the
  // second in a row); the person's own press is told at once.
  const autoLogged = await logSays(d, `not installed (${expect})`, 60_000);
  const quietFirst = !a.updates().some((u) => u.state === 'failed');
  const atApply = a.messages.length;
  a.send({ type: 'bridgeUpdateApply' });
  const failed = await a.update('failed', 90_000, atApply);
  await sleep(4000);
  const shaAfter = await shaFile(d.exe);
  const stray = strays(d);
  const alive = a.exit === null;
  const httpCode = await httpAnswers();
  const at = a.messages.length;
  a.send({ type: 'bridgeUpdateAuto', on: false });
  const nmReply = await a.waitFor((m) => m.type === 'bridgeUpdate' && m.auto === false, 8000, at);
  await a.stop();
  srv.routes.set(NEW_URL_PATH, { body: NEW_BYTES, mode: 'throttled' });
  const log = updateLogLines(d);
  record(name, `Tampered download (${variant}): refused, program unchanged, no stray file, Bridge alive`, [
    C(`automatic try refused it (${expect}) and said nothing to Pinako (first failure)`, autoLogged && quietFirst, a.updates()),
    C(`Update now: failed with code ${expect}, shown at once`, failed && failed.m.code === expect, failed && failed.m),
    C('program unchanged (old SHA)', shaAfter === OLD_SHA, shaAfter),
    C('no .new-* / .old-* file left', stray.length === 0, stray),
    C('process still running after the failure', alive, a.exit),
    C('still answers HTTP on 37611', typeof httpCode === 'number', httpCode),
    C('still answers native messaging', !!nmReply, nmReply && nmReply.m),
    C('log says the Bridge is unchanged', log.some((l) => l.includes(`not installed (${expect})`) && l.includes('unchanged')), log),
    C('never reported installed or restarting', !a.updates().some((u) => u.state === 'installed' || u.state === 'restarting'), a.updates()),
  ], { pid: a.pid, messages: a.updates(), requests: srv.requests.filter((q) => q.t >= since), log, state: readState(d), files: listing(d.pinako), httpCode, shaAfter });
}

async function logSays(d, text, ms) {
  for (let i = 0; i < ms / 100; i++) { if (updateLogLines(d).some((l) => l.includes(text))) return true; await sleep(100); }
  return false;
}

// A list the Bridge must refuse: nothing downloaded; asked to apply, it fails with the code.
async function caseRefusedList(name, title, list, expectCode) {
  const d = caseDirs(name); install(d);
  srv.list = list;
  srv.routes.set(NEW_URL_PATH, { body: NEW_BYTES, mode: 'throttled' });
  await portFree();
  const since = stamp().t;
  const a = startBridge(d, name);
  const hello = await a.waitFor((m) => m.type === 'getTree');
  // Let the automatic check run a few times (first at 1.5 s, then every 3 s).
  for (let i = 0; i < 160 && !updateLogLines(d).some((l) => l.includes(`(${expectCode})`)); i++) await sleep(50);
  await sleep(5000);
  const autoLog = updateLogLines(d);
  const at = a.messages.length;
  a.send({ type: 'bridgeUpdateApply' });
  const failed = await a.update('failed', 20_000, at);
  await sleep(1000);
  const shaAfter = await shaFile(d.exe);
  const alive = a.exit === null;
  await a.stop();
  const st = readState(d);
  record(name, title, [
    C(`automatic check logged "list refused (${expectCode})"`, autoLog.some((l) => l.includes(`list refused (${expectCode})`)), autoLog),
    C('Pinako never told "available"', !a.updates().some((u) => u.state === 'available' || u.state === 'downloading'), a.updates()),
    C(`Apply answered failed with code ${expectCode}`, failed && failed.m.code === expectCode, failed && failed.m),
    C('nothing downloaded', downloads(since).length === 0, downloads(since)),
    C('program unchanged', shaAfter === OLD_SHA, shaAfter),
    C('state file holds no available / highestSeen', !st || (!st.available && !st.highestSeen), st),
    C('Bridge still running', alive, a.exit),
  ], { pid: a.pid, messages: a.updates(), requests: srv.requests.filter((q) => q.t >= since), log: updateLogLines(d), state: st, files: listing(d.pinako) });
}

async function caseRedirectOff() {
  const name = 'case6-redirect-off-list';
  const d = caseDirs(name); install(d);
  const redirectPath = '/dl/v1.3.91/redirect.exe';
  srv.routes.set(redirectPath, { mode: 'redirect', location: 'https://downloads.example.invalid/pinako-mcp-service.exe' });
  srv.list = signed({ assets: { [KEY]: { url: `${SITE}${redirectPath}`, size: NEW_BYTES.length, sha256: NEW_SHA } } });
  await portFree();
  const since = stamp().t;
  const a = startBridge(d, name);
  await a.waitFor((m) => m.type === 'getTree');
  const autoLogged = await logSays(d, 'not installed (BAD_ADDRESS)', 30_000);
  const quietFirst = !a.updates().some((u) => u.state === 'failed');
  const atApply = a.messages.length;
  a.send({ type: 'bridgeUpdateApply' });
  const failed = await a.update('failed', 30_000, atApply);
  await sleep(1500);
  const shaAfter = await shaFile(d.exe);
  const alive = a.exit === null;
  await a.stop();
  const dl = downloads(since);
  record(name, 'Download redirect to a host not on the trust list is refused', [
    C('automatic try refused it (BAD_ADDRESS) and said nothing to Pinako (first failure)', autoLogged && quietFirst, a.updates()),
    C('Update now: failed with BAD_ADDRESS, shown at once', failed && failed.m.code === 'BAD_ADDRESS', failed && failed.m),
    C('only the redirecting address was requested here', dl.length >= 1 && dl.every((q) => q.url === redirectPath), dl),
    C('program unchanged, no stray file', shaAfter === OLD_SHA && strays(d).length === 0, { shaAfter, strays: strays(d) }),
    C('Bridge still running', alive, a.exit),
  ], { pid: a.pid, messages: a.updates(), requests: srv.requests.filter((q) => q.t >= since), log: updateLogLines(d), state: readState(d), files: listing(d.pinako) });
}

async function caseNotNewer(version) {
  const name = `case7-not-newer-${version}`;
  const d = caseDirs(name); install(d);
  srv.list = signed({ version });
  await portFree();
  const since = stamp().t;
  const a = startBridge(d, name);
  await a.waitFor((m) => m.type === 'getTree');
  await sleep(8000);
  const at = a.messages.length;
  a.send({ type: 'bridgeUpdateApply' });
  await sleep(3000);
  const shaAfter = await shaFile(d.exe);
  const alive = a.exit === null;
  await a.stop();
  const states = a.updates().filter((u) => u.type === 'bridgeUpdate').map((u) => u.state);
  record(name, `A list offering ${version} (running 1.3.90) does nothing`, [
    C('lists were fetched', listFetches(since).length >= 2, listFetches(since).length),
    C('nothing downloaded', downloads(since).length === 0, downloads(since)),
    C('never available / downloading / failed', !states.some((s) => ['available', 'downloading', 'verifying', 'installed', 'failed'].includes(s)), states),
    C('program unchanged', shaAfter === OLD_SHA, shaAfter),
    C('no refusal logged (it is simply up to date)', !updateLogLines(d).some((l) => l.includes('refused') || l.includes('not installed')), updateLogLines(d)),
    C('Bridge still running', alive, a.exit),
  ], { pid: a.pid, messages: a.updates(), requests: srv.requests.filter((q) => q.t >= since), log: updateLogLines(d), state: readState(d), files: listing(d.pinako) });
}

// A correctly listed build (right size and SHA-256 in a trusted list) that carries no Windows signature,
// while the build's trust requires Pinako's signer: refused, program unchanged. Only in a signed build set.
async function caseUnsigned() {
  const name = 'case8-unsigned-build';
  if (!fs.existsSync(UNSIGNED_EXE)) throw new Error(`no ${UNSIGNED_EXE}: make it with prepare.mjs (Windows, signed builds)`);
  const d = caseDirs(name); install(d);
  const body = fs.readFileSync(UNSIGNED_EXE);
  const p = '/dl/v1.3.91/unsigned.exe';
  srv.routes.set(p, { body, mode: 'length' });
  srv.list = signed({ assets: { [KEY]: { url: `${SITE}${p}`, size: body.length, sha256: sha(body) } } });
  await portFree();
  const since = stamp().t;
  const a = startBridge(d, name);
  await a.waitFor((m) => m.type === 'getTree');
  const autoLogged = await logSays(d, 'not installed (CODE_SIGNATURE_BAD)', 90_000);
  const quietFirst = !a.updates().some((u) => u.state === 'failed');
  const atApply = a.messages.length;
  a.send({ type: 'bridgeUpdateApply' });
  const failed = await a.update('failed', 90_000, atApply);
  await sleep(1500);
  const shaAfter = await shaFile(d.exe);
  const alive = a.exit === null;
  await a.stop();
  const log = updateLogLines(d);
  record(name, 'A listed build with no Windows signature is refused when the trust names a signer', [
    C('automatic try refused it (CODE_SIGNATURE_BAD) and said nothing to Pinako (first failure)', autoLogged && quietFirst, a.updates()),
    C('Update now: failed with CODE_SIGNATURE_BAD, shown at once', failed && failed.m.code === 'CODE_SIGNATURE_BAD', failed && failed.m),
    C('it was downloaded (the list was good) and then refused', downloads(since).some((q) => q.url === p), downloads(since)),
    C('program unchanged, no stray file', shaAfter === OLD_SHA && strays(d).length === 0, { shaAfter, strays: strays(d) }),
    C('never reported installed or restarting', !a.updates().some((u) => u.state === 'installed' || u.state === 'restarting'), a.updates()),
    C('Bridge still running', alive, a.exit),
  ], { pid: a.pid, messages: a.updates(), requests: srv.requests.filter((q) => q.t >= since), log, state: readState(d), files: listing(d.pinako), shaAfter });
}

const CASES = {
  'case1-normal': caseNormal,
  'case8-unsigned-build': caseUnsigned,
  'case2-switch-off': caseSwitchOff,
  'case3-tampered-flipped': () => caseTampered('flipped'),
  'case3-tampered-truncated-length': () => caseTampered('truncated-length'),
  'case3-tampered-truncated-chunked': () => caseTampered('truncated-chunked'),
  'case4-wrong-line-2': () => caseRefusedList('case4-wrong-line-2', 'Correctly signed list for line 2 (version 1.3.92) is refused', signed({ line: 2, version: '1.3.92' }), 'WRONG_LINE'),
  'case4-wrong-major-2.0.0': () => caseRefusedList('case4-wrong-major-2.0.0', 'Correctly signed line-1 list offering 2.0.0 is refused', signed({ version: '2.0.0' }), 'WRONG_LINE'),
  'case5-untrusted-key-same-id': () => caseRefusedList('case5-untrusted-key-same-id', 'List signed by an untrusted key under the trusted key id is refused', signed({}, { key: KEY_STRANGER, keyId: 't1' }), 'SIGNATURE_BAD'),
  'case5-unknown-key-id': () => caseRefusedList('case5-unknown-key-id', 'List signed by an unknown key (unknown id) is refused', signed({}, { key: KEY_STRANGER, keyId: 'x9' }), 'SIGNATURE_MISSING'),
  'case5-changed-after-signing': () => caseRefusedList('case5-changed-after-signing', 'Release-tool list changed after signing is refused', tamperedAfterSigning(), 'SIGNATURE_BAD'),
  'case6-redirect-off-list': caseRedirectOff,
  'case7-not-newer-1.3.90': () => caseNotNewer('1.3.90'),
  'case7-not-newer-1.3.89': () => caseNotNewer('1.3.89'),
};

if (!WIN) delete CASES['case8-unsigned-build'];   // a Windows signature exists only on Windows
const wanted = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(CASES);
try {
  console.log(`old build ${OLD_SHA}\nnew build ${NEW_SHA}`);
  for (const n of wanted) {
    try { await CASES[n](); }
    catch (e) { results.push({ name: n, pass: false, error: String(e && e.stack || e) }); console.log(`\n=== ${n}: ERROR ${e && e.stack || e}`); }
  }
} finally {
  for (const c of live) { try { c.kill(); } catch (_) {} }
  await new Promise((r) => server.close(r));
}

const outJson = path.join(WORK, `results-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
fs.writeFileSync(outJson, JSON.stringify({ platform: KEY, oldSha: OLD_SHA, newSha: NEW_SHA, results }, null, 2));
console.log(`\nraw results: ${outJson}`);
const passed = results.filter((r) => r.pass).length;
console.log(`${passed}/${results.length} cases passed (${KEY})`);
if (passed !== results.length || results.length === 0) process.exitCode = 1;
