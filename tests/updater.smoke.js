// The Bridge's self-update, end to end against a web server on this computer
// (update/updater.js): a good release is checked and swapped in; anything
// tampered, mis-sized, off-site, from the wrong line or that fails a check is
// refused with the old program untouched. Temp folders only.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import tls from 'node:tls';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createUpdater, runSelfTest, runStartTest, stateNames, FAIL_NOTICE_AFTER, trustSystemCertificates } from '../update/updater.js';
import { bridgeIsQuiet } from '../update/quiet.js';
import { readTestTrust, trustLineOf, PRODUCTION_TRUST } from '../update/trust.js';
import { signerMatches, checkWindowsSignature, readWindowsSignature } from '../update/authenticode.js';
import { makeKeyPair, buildPayload, signPayload } from '../setup/update-release.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pinako-updater-'));
const key = makeKeyPair();
const stranger = makeKeyPair();
const sha = (b) => createHash('sha256').update(b).digest('hex');
const OLD = Buffer.from('the old program');
const NEW = Buffer.from('the new program, version 1.3.9, '.repeat(4000));   // ~128 KB, several chunks

// ── The server: one release list and one download, each swappable per case ──
const srv = { list: null, listStatus: 200, body: NEW, hits: { list: 0, dl: 0 }, redirectTo: null, declare: null, endless: false, sent: 0, slow: false, closedEarly: 0 };
const ENDLESS_CAP = 40 * 1024 * 1024;
const server = http.createServer((req, res) => {
  if (req.url === '/gone.json') { res.writeHead(404); res.end('no'); return; }
  if (req.url === '/list.json') {
    srv.hits.list++;
    if (srv.listStatus !== 200) { res.writeHead(srv.listStatus); res.end(); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(srv.list); return;
  }
  if (req.url.startsWith('/dl/')) {
    srv.hits.dl++;
    // The client hung up before the answer was complete. Counted for its own case only: on a
    // busy computer the hang-up of an earlier case can arrive after the next one has begun.
    const mine = srv.hits;
    res.on('close', () => { if (!res.writableFinished && srv.hits === mine) srv.closedEarly++; });
    if (srv.slow) {
      // The first part now, the rest never: a download that is still under way.
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': srv.body.length });
      res.write(srv.body.subarray(0, 70_000)); return;
    }
    if (srv.redirectTo) { res.writeHead(302, { Location: srv.redirectTo }); res.end(); return; }
    if (srv.endless) {
      // Keeps sending long past what the list promised, until the client hangs up.
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      const block = Buffer.alloc(64 * 1024, 1);
      const more = () => {
        if (res.destroyed || srv.sent >= ENDLESS_CAP) { res.end(); return; }
        srv.sent += block.length;
        res.write(block, () => setImmediate(more));
      };
      more(); return;
    }
    const head = { 'Content-Type': 'application/octet-stream' };
    if (srv.declare !== 'none') head['Content-Length'] = srv.declare || srv.body.length;
    res.writeHead(200, head);
    res.end(srv.body); return;
  }
  if (req.url === '/elsewhere') { res.writeHead(200); res.end(NEW); return; }
  res.writeHead(404); res.end();
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

const trust = readTestTrust({
  keys: [{ id: 't1', x: key.x }],
  manifestUrls: [`${base}/list.json`],
  assetPrefix: `${base}/dl/`,
});
const STATE = stateNames(trust).state;
const SWITCH = stateNames(trust).switch;
const LOCK = stateNames(trust).lock;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// A file that can be read but not written: a folder where its temp file goes.
const blockWrites = (file) => fs.mkdirSync(`${file}.${process.pid}.tmp`, { recursive: true });
const unblockWrites = (file) => fs.rmdirSync(`${file}.${process.pid}.tmp`);
const listFor = (over = {}, signer = key) => signPayload({
  ...buildPayload({
    product: 'pinako-ai-bridge', line: 1, version: '1.3.9', published: '2026-12-12T00:00:00.000Z',
    assets: { 'win32-x64': { url: `${base}/dl/svc.exe`, size: NEW.length, sha256: sha(NEW) } },
  }), ...over,
}, signer.privatePem, 't1');

let n = 0;
function fresh(over = {}) {
  const dir = path.join(root, `case-${++n}`);
  fs.mkdirSync(dir);
  const target = path.join(dir, 'svc.exe');
  fs.writeFileSync(target, OLD);
  Object.assign(srv, { list: listFor(), listStatus: 200, body: NEW, redirectTo: null, declare: null, endless: false, sent: 0, slow: false, closedEarly: 0 });
  srv.hits = { list: 0, dl: 0 };
  const calls = { selfTest: [], startTest: [], changes: 0, log: [] };
  const make = (extra = {}) => createUpdater({
    trust, currentVersion: '1.3.7', targetPath: target, stateDir: path.join(dir, 'state'), platformKey: 'win32-x64',
    log: (m) => calls.log.push(m), onChange: () => { calls.changes++; },
    selfTest: async (file, version) => { calls.selfTest.push({ file, version, bytes: fs.readFileSync(file) }); },
    startTest: async (file) => { calls.startTest.push({ file, bytes: fs.readFileSync(file), after: calls.selfTest.length }); },
    platform: 'win32',
    ...over, ...extra,
  });
  const names = () => fs.readdirSync(dir).filter((x) => x !== 'state').sort();
  const untouched = () => {
    assert.deepEqual(fs.readFileSync(target), OLD, 'the old program is still the program');
    assert.deepEqual(names(), ['svc.exe'], 'no download left behind');
  };
  const stateFile = path.join(dir, 'state', STATE);
  const switchFile = path.join(dir, 'state', SWITCH);
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  const state = () => { try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch (_) { return {}; } };
  const setState = (fn) => { const s = state(); fn(s); fs.writeFileSync(stateFile, JSON.stringify(s)); };
  const sw = () => { try { return JSON.parse(fs.readFileSync(switchFile, 'utf8')); } catch (_) { return null; } };
  return { dir, target, calls, make, up: make(), names, untouched, state, setState, stateFile, switchFile, sw };
}
// The person asked ("Update now") and it was refused: said at once, program untouched.
// `list`: the release list itself was refused, so no build was tried, and that
// is not written down as a failure of one.
const refused = async (c, code, { list = false } = {}) => {
  const r = await c.up.apply();
  assert.equal(r.ok, false, `refused (${code})`);
  assert.equal(r.code, code);
  c.untouched();
  assert.equal(c.up.status().state, 'failed');
  assert.equal(c.up.status().code, code);
  if (list) assert.equal(c.state().lastError, undefined, 'a refused list is not a failed build');
  else {
    assert.equal(c.state().lastError.code, code);
    assert.equal(c.state().lastError.manual, true);
  }
  assert.equal(c.state().installed, undefined);
  return r;
};

// ── Looking does not download ───────────────────────────────────────────────
{
  const c = fresh();
  assert.deepEqual(c.up.status(), { can: true, auto: false, state: 'none', version: '' });
  let r = await c.up.check();
  assert.equal(r.ok, true); assert.equal(r.update.version, '1.3.9');
  assert.deepEqual(c.up.status(), { can: true, auto: false, state: 'available', version: '1.3.9' });
  assert.deepEqual(srv.hits, { list: 1, dl: 0 }, 'the list was read; the program was not downloaded');
  c.untouched();
  // Asked again soon: answered from the last look, no second fetch.
  r = await c.up.check();
  assert.equal(r.cached, true); assert.equal(r.update.version, '1.3.9');
  assert.equal(srv.hits.list, 1);
  // tick() without "automatically": still nothing downloaded.
  await c.up.tick();
  assert.equal(srv.hits.dl, 0); c.untouched();
}

// ── A good release goes in ──────────────────────────────────────────────────
{
  const c = fresh();
  const r = await c.up.apply();
  assert.deepEqual(r, { ok: true, installed: true, version: '1.3.9' });
  assert.deepEqual(fs.readFileSync(c.target), NEW, 'the new program is in place');
  const left = c.names();
  assert.equal(left.length, 2);
  assert.match(left[1], /^svc\.exe\.old-\d+$/, 'the old program was renamed aside, not deleted');
  assert.deepEqual(fs.readFileSync(path.join(c.dir, left[1])), OLD);
  // It was run once before it was let in, as the file that then went in.
  assert.equal(c.calls.selfTest.length, 1);
  assert.equal(c.calls.selfTest[0].version, '1.3.9');
  assert.match(path.basename(c.calls.selfTest[0].file), /^svc\.exe\.new-\d+$/);
  assert.deepEqual(c.calls.selfTest[0].bytes, NEW);
  // The person asked for it ("Update now"), so Pinako follows it to the end.
  assert.deepEqual(c.up.status(), { can: true, auto: false, state: 'installed', version: '1.3.9', manual: true });
  assert.deepEqual(c.up.restartPending(), { version: '1.3.9' });
  assert.equal(c.state().installed.manual, true);
  assert.equal(c.state().installed.version, '1.3.9');
  assert.equal(c.state().installed.from, '1.3.7');
  assert.equal(c.state().installed.path, c.target);
  assert.equal(fs.existsSync(path.join(c.dir, 'state', LOCK)), false, 'the lock is given back');
  assert.ok(c.calls.changes >= 3, 'Pinako is told as it goes');
  // Asked again: it is already in. Nothing is downloaded twice.
  const dl = srv.hits.dl;
  assert.deepEqual(await c.up.apply(), { ok: true, installed: true, version: '1.3.9', already: true });
  assert.equal(srv.hits.dl, dl);

  // A process that was already running when the install happened is the one
  // that must end for it, however late it gets round to looking: what counts
  // is when the PROCESS started (here: this test process, long before).
  assert.deepEqual(c.make().restartPending(), { version: '1.3.9' });

  // TAKEN BACK. An old Bridge that starts AFTER that install (the person put
  // the older build back) must not end itself for it, again and again, and
  // must not fetch that version again by itself. The record stays: another
  // process may still be waiting on it.
  await new Promise((r2) => setTimeout(r2, 5));
  fs.writeFileSync(c.target, OLD);                       // the older build is back
  c.setState((s) => { delete s.available; });           // as the install left it
  const later = c.make({ startedAt: Date.now(), autoDefault: true });
  assert.equal(later.restartPending(), null);
  assert.equal(c.state().installed.version, '1.3.9', 'the record is left for the others');
  assert.equal(c.state().skipAuto.version, '1.3.9');
  assert.equal(c.state().lastCheckAt, undefined, 'the next look fetches the list again, so the version can be offered');
  assert.notEqual(later.status().state, 'installed');
  assert.ok(c.calls.log.some((m) => m.includes('taken back from 1.3.9')));
  const before = srv.hits.dl;
  const lists = srv.hits.list;
  await later.tick(); await later.tick();
  assert.equal(srv.hits.list, lists + 1);
  assert.equal(srv.hits.dl, before, 'the version this computer was taken back from is not installed again by itself');
  // ...so, with the switch on, Pinako offers it as "ready" (owner 2026-12-12).
  assert.deepEqual(later.status(), { can: true, auto: true, state: 'available', version: '1.3.9', manual: true });
  // A newer version is taken as usual...
  srv.list = listFor({ version: '1.3.10' });
  c.setState((s) => { delete s.lastCheckAt; });
  assert.equal((await later.tick()).version, '1.3.10');
  assert.equal(c.state().skipAuto, undefined);
  assert.equal(c.state().installed.manual, false, 'an automatic install is not followed in the strip');
  assert.equal(later.status().manual, undefined);
  // ...and so is the same version when the person asks for it.
  {
    const d = fresh();
    await d.up.apply();
    fs.writeFileSync(d.target, OLD);
    await new Promise((r2) => setTimeout(r2, 5));
    const back = d.make({ startedAt: Date.now(), autoDefault: true });
    assert.equal(back.restartPending(), null);
    await back.tick();
    assert.deepEqual(fs.readFileSync(d.target), OLD);
    assert.equal((await back.apply()).installed, true);
    assert.deepEqual(fs.readFileSync(d.target), NEW);
  }
  // An install another copy of the Bridge made in ANOTHER folder is not this one's.
  {
    const d = fresh();
    d.setState((s) => { s.installed = { version: '1.3.9', at: Date.now() + 1000, from: '1.3.7', path: path.join(root, 'elsewhere', 'svc.exe') }; });
    assert.equal(d.up.restartPending(), null);
    d.setState((s) => { s.installed.path = d.target; });
    assert.deepEqual(d.up.restartPending(), { version: '1.3.9' });
  }
  // The clock stepped back after this process started (a laptop waking, a time
  // sync), then it installed a build: its own install is not "taken back".
  {
    const d = fresh();
    const started = Date.now();
    const self = d.make({ startedAt: started, now: () => started - 3600_000 });
    assert.equal((await self.apply()).installed, true);
    assert.deepEqual(self.restartPending(), { version: '1.3.9' }, 'it ends for its own install');
    assert.equal(d.state().skipAuto, undefined, 'and does not hold that version back');
    assert.equal(self.status().state, 'installed');
  }
  // The new build cleans up after the old one.
  c.make({ currentVersion: '1.3.10' }).cleanOldCopies();
  assert.deepEqual(c.names(), ['svc.exe']);
}

// ── Refused, with the old program untouched ─────────────────────────────────
// Different bytes of the same size: the fingerprint decides.
{ const c = fresh(); srv.body = Buffer.from(NEW); srv.body[100] ^= 1; await refused(c, 'HASH_MISMATCH'); assert.equal(c.calls.selfTest.length, 0, 'a file that failed the check is never run'); }
// More bytes than promised, with and without the server admitting it.
{ const c = fresh(); srv.body = Buffer.concat([NEW, Buffer.from('extra')]); await refused(c, 'SIZE_MISMATCH'); }
{ const c = fresh(); srv.body = Buffer.concat([NEW, Buffer.alloc(300_000, 7)]); srv.declare = 'none'; await refused(c, 'SIZE_MISMATCH'); }
// A server that never stops sending: the download is cut off at the promised
// size, not left to fill the disk.
{
  const c = fresh(); srv.endless = true;
  await refused(c, 'SIZE_MISMATCH');
  assert.ok(srv.sent < ENDLESS_CAP / 4, `stopped early (the server had sent ${srv.sent} bytes)`);
}
// Fewer.
{ const c = fresh(); srv.body = NEW.subarray(0, NEW.length - 10); srv.declare = 'none'; await refused(c, 'SIZE_MISMATCH'); }
// The download address answers with a redirect off the list of hosts.
{ const c = fresh(); srv.redirectTo = 'http://example.com/svc.exe'; await refused(c, 'BAD_ADDRESS'); }
{ const c = fresh(); srv.redirectTo = 'file:///c:/windows/system32/calc.exe'; await refused(c, 'BAD_ADDRESS'); }
// A redirect that stays on this computer is followed, and the fingerprint still decides.
{ const c = fresh(); srv.redirectTo = `${base}/elsewhere`; assert.equal((await c.up.apply()).ok, true); assert.deepEqual(fs.readFileSync(c.target), NEW); }
// The list itself: signed by someone else, for another line, not newer.
{ const c = fresh(); srv.list = listFor({}, stranger); await refused(c, 'SIGNATURE_BAD', { list: true }); assert.equal(srv.hits.dl, 0); }
{ const c = fresh(); srv.list = listFor({ line: 2, version: '2.0.0' }); await refused(c, 'WRONG_LINE', { list: true }); assert.equal(srv.hits.dl, 0); }
{ const c = fresh(); srv.list = listFor({ version: '2.0.0' }); await refused(c, 'WRONG_LINE', { list: true }); }
{ const c = fresh(); srv.listStatus = 500; await refused(c, 'LIST_HTTP', { list: true }); }
{
  const c = fresh(); srv.list = listFor({ version: '1.3.7' });
  assert.deepEqual(await c.up.apply(), { ok: true, installed: false, reason: 'UP_TO_DATE' });
  c.untouched(); assert.equal(srv.hits.dl, 0);
}
// The new program does not start, or is not the promised version.
{ const c = fresh({ selfTest: async () => { const e = new Error('it did not start'); e.code = 'SELF_TEST_FAILED'; throw e; } }); await refused(c, 'SELF_TEST_FAILED'); }
// The swap itself fails (a locked folder): the old program is still the program.
{ const c = fresh({ swap: () => { throw Object.assign(new Error('EPERM: locked'), { code: 'EPERM' }); } }); await refused(c, 'EPERM'); }
// Windows code signing, once it is on: signed by someone else is refused, by Pinako goes in.
{
  const signers = [{ eku: '1.3.6.1.4.1.311.97.1.2.3', rootThumbprint: 'AB' }];
  const seen = [];
  let c = fresh({ trust: { ...trust, windowsSigners: signers }, checkSignature: async (f, s) => { seen.push(s); return { ok: false, code: 'CODE_SIGNER_WRONG', message: 'no' }; } });
  await refused(c, 'CODE_SIGNER_WRONG');
  assert.deepEqual(seen, [signers]);
  assert.equal(c.calls.selfTest.length, 0, 'a file with the wrong signer is never run');
  c = fresh({ trust: { ...trust, windowsSigners: signers }, checkSignature: async () => ({ ok: true }) });
  assert.equal((await c.up.apply()).ok, true);
  // Off (no signers): it is not asked at all.
  c = fresh({ checkSignature: async () => { throw new Error('must not be called'); } });
  assert.equal((await c.up.apply()).ok, true);
}

// ── A replayed older list ───────────────────────────────────────────────────
{
  const c = fresh();
  await c.up.check();                                   // this computer has now seen 1.3.9
  srv.list = listFor({ version: '1.3.8' });             // genuine, signed, but older
  await refused(c, 'ROLLBACK', { list: true });
  assert.equal(c.state().highestSeen, '1.3.9');
}
// A newer build this Bridge cannot take by itself (the installer must) still
// counts as seen: an older list replayed afterwards is a step back.
{
  const c = fresh();
  srv.list = listFor({ version: '1.4.0', minFrom: '1.3.8' });
  const r = await c.up.check();
  assert.equal(r.ok, true); assert.equal(r.update, null); assert.equal(r.reason, 'NEEDS_INSTALLER');
  assert.equal(c.state().highestSeen, '1.4.0');
  assert.equal(c.up.status().state, 'none');
  srv.list = listFor({ version: '1.3.9' });
  await refused(c, 'ROLLBACK', { list: true });
}
// A replayed list at or below the running version is a step back too: it must
// not clear the newer version on offer, nor count as a fresh check.
{
  const c = fresh();
  await c.up.check();                                   // 1.3.9 seen, and on offer
  srv.list = listFor({ version: '1.3.6' });             // genuine, signed, older than the running 1.3.7
  c.setState((s) => { delete s.lastCheckAt; });
  const r = await c.up.check();
  assert.equal(r.ok, false); assert.equal(r.code, 'ROLLBACK');
  assert.equal(c.state().available.version, '1.3.9', 'what is on offer stays');
  assert.equal(c.state().lastCheckAt, undefined, 'not counted as a fresh check');
}

// ── The second address is used when the first is down ───────────────────────
{
  const c = fresh({ trust: { ...trust, manifestUrls: [`${base}/gone.json`, `${base}/list.json`] } });
  assert.equal((await c.up.check()).update.version, '1.3.9');
}
// Neither answers: no update is claimed, and it is not asked again at once.
{
  const c = fresh({ trust: { ...trust, manifestUrls: [`${base}/gone.json`] } });
  const r = await c.up.check();
  assert.equal(r.ok, false); assert.equal(r.code, 'LIST_HTTP');
  assert.equal(c.up.status().state, 'none');
  assert.equal((await c.up.check()).cached, true);
}
// No keys built in: the updater is off and never touches the network.
{
  const c = fresh({ trust: { ...trust, keys: [] } });
  assert.equal((await c.up.check()).code, 'NO_TRUSTED_KEYS');
  assert.equal((await c.up.apply()).code, 'NO_TRUSTED_KEYS');
  assert.equal(srv.hits.list, 0); c.untouched();
}

// ── One at a time ───────────────────────────────────────────────────────────
{
  const c = fresh();
  fs.mkdirSync(path.join(c.dir, 'state'), { recursive: true });
  const lock = path.join(c.dir, 'state', LOCK);
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now() }));   // a live process holds it
  let r = await c.up.apply();
  assert.equal(r.code, 'BUSY'); c.untouched(); assert.equal(srv.hits.dl, 0);
  assert.equal(fs.existsSync(lock), true, 'someone else\'s lock is left alone');
  fs.writeFileSync(lock, JSON.stringify({ pid: 2 ** 22 + 12345, at: Date.now() }));   // its holder is gone
  r = await c.up.apply();
  assert.equal(r.ok, true);
  // Two asks at once in one process: one download.
  const d = fresh();
  const [a, b] = await Promise.all([d.up.apply(), d.up.apply()]);
  assert.deepEqual([a.ok, b.ok].sort(), [false, true]);
  assert.equal(srv.hits.dl, 1);
}

// ── "Automatically from now on" ─────────────────────────────────────────────
{
  const c = fresh();
  c.up.setAuto(true);
  assert.equal(c.up.status().auto, true);
  assert.equal(c.make().status().auto, true, 'the choice is the computer\'s, not one process\'s');
  assert.equal(c.sw().auto, true, 'kept in a file of its own');
  assert.ok(Number.isFinite(c.sw().at));
  const r = await c.up.tick();
  assert.equal(c.state().auto, undefined, 'the shared notes never carry the switch');
  assert.equal(r.installed, true);
  assert.deepEqual(fs.readFileSync(c.target), NEW);
  // A release that fails is not downloaded again on every tick.
  const d = fresh();
  d.up.setAuto(true);
  srv.body = Buffer.from(NEW); srv.body[5] ^= 1;
  assert.equal((await d.up.tick()).code, 'HASH_MISMATCH');
  assert.equal(d.state().lastError.manual, false);
  const dl = srv.hits.dl;
  await d.up.tick(); await d.up.tick();
  assert.equal(srv.hits.dl, dl, 'no second download so soon');
  d.untouched();
  // ...but the person asking for it tries again.
  srv.body = NEW;
  assert.equal((await d.up.apply()).ok, true);
  // Off again.
  c.up.setAuto(false);
  assert.equal(c.make().status().auto, false);

  // Quiet by default (what the Bridge itself asks for): nobody chose, so it installs.
  const q = fresh({ autoDefault: true });
  assert.equal(q.up.status().auto, true);
  assert.equal((await q.up.tick()).installed, true);
  // ...and "off" is respected over that default: told, nothing downloaded.
  const o = fresh({ autoDefault: true });
  o.up.setAuto(false);
  assert.equal(o.up.status().auto, false);
  await o.up.tick(); await o.up.tick();
  assert.equal(srv.hits.dl, 0); o.untouched();
  assert.equal(o.up.status().state, 'available');
}

// ── Failures: who is told, when, and how often it tries again ───────────────
{
  // A clock the test moves. The list stays "just checked", so only the wait
  // after a failure decides whether a tick downloads.
  const H = 3600_000;
  let clock = Date.now();
  const c = fresh({ now: () => clock, autoDefault: true });
  const tickAt = async (t) => { clock = t; c.setState((s) => { if (s.available) s.lastCheckAt = clock; }); return c.up.tick(); };
  srv.body = Buffer.from(NEW); srv.body[9] ^= 1;
  const t0 = clock;

  // The first automatic failure is quiet: one bad download is not news.
  assert.equal((await tickAt(t0)).code, 'HASH_MISMATCH');
  assert.equal(srv.hits.dl, 1);
  assert.equal(c.state().lastError.count, 1);
  assert.equal(c.up.status().state, 'available', 'nothing is shown after one automatic failure');
  assert.equal(c.make().status().state, 'available');
  // Not again for 6 hours.
  await tickAt(t0 + 5 * H); assert.equal(srv.hits.dl, 1);
  // The second in a row is shown, with the reason, and it STAYS shown: in this
  // process after its next look at the list, and in any other Bridge process.
  assert.equal(FAIL_NOTICE_AFTER, 2);
  assert.equal((await tickAt(t0 + 6 * H + 1)).code, 'HASH_MISMATCH');
  assert.equal(srv.hits.dl, 2);
  assert.equal(c.state().lastError.count, 2);
  assert.deepEqual(c.up.status(), { can: true, auto: true, state: 'failed', version: '1.3.9', code: 'HASH_MISMATCH' });
  await c.up.check({ force: true });
  assert.equal(c.up.status().state, 'failed', 'still told after the next check');
  assert.deepEqual(c.make().status(), { can: true, auto: true, state: 'failed', version: '1.3.9', code: 'HASH_MISMATCH' });
  // Then a day, then three days, and three days from then on: not 90 MB every 6 hours for ever.
  const t2 = t0 + 6 * H + 1;
  await tickAt(t2 + 23 * H); assert.equal(srv.hits.dl, 2);
  await tickAt(t2 + 24 * H + 1); assert.equal(srv.hits.dl, 3);
  const t3 = t2 + 24 * H + 1;
  await tickAt(t3 + 71 * H); assert.equal(srv.hits.dl, 3);
  await tickAt(t3 + 72 * H + 1); assert.equal(srv.hits.dl, 4);
  const t4 = t3 + 72 * H + 1;
  await tickAt(t4 + 71 * H); assert.equal(srv.hits.dl, 4);
  assert.equal(c.state().lastError.count, 4);

  // The release list cannot be read when the person presses "Update now": they
  // are told at once, but the record of the failed BUILD is not replaced, so
  // the automatic wait still holds.
  srv.listStatus = 500;
  let r = await c.up.apply();
  assert.equal(r.code, 'LIST_HTTP');
  assert.equal(c.up.status().state, 'failed'); assert.equal(c.up.status().code, 'LIST_HTTP');
  assert.equal(c.state().lastError.code, 'HASH_MISMATCH');
  assert.equal(c.state().lastError.version, '1.3.9');
  assert.equal(c.state().lastError.count, 4);
  srv.listStatus = 200;
  await tickAt(t4 + 71 * H + 5); assert.equal(srv.hits.dl, 4, 'the wait still holds');

  // A failure dated in the future (the clock was changed) holds nothing back.
  await tickAt(t0 - H); assert.equal(srv.hits.dl, 5);

  // A newer version on offer: the old failure is no longer the news.
  srv.list = listFor({ version: '1.3.10' });
  await c.up.check({ force: true });
  assert.deepEqual(c.up.status(), { can: true, auto: true, state: 'available', version: '1.3.10' });
  // And once a build goes in, the record is gone.
  srv.body = NEW;
  srv.list = listFor({ version: '1.3.10' });
  assert.equal((await c.up.apply()).installed, true);
  assert.equal(c.state().lastError, undefined);
}
// An automatic try whose fresh look at the list fails is just a failed check: quiet, nothing written down.
{
  const c = fresh({ autoDefault: true });
  await c.up.check();
  srv.listStatus = 500;
  const r = await c.up.apply({ manual: false });
  assert.equal(r.ok, false); assert.equal(r.code, 'LIST_HTTP');
  assert.equal(c.state().lastError, undefined);
  assert.equal(c.up.status().state, 'available');
  c.untouched();
}
// A try the person asked for is told at once, and any other Bridge process says the same.
{
  const c = fresh();
  srv.body = Buffer.from(NEW); srv.body[3] ^= 1;
  await refused(c, 'HASH_MISMATCH');
  assert.equal(c.state().lastError.count, 1);
  assert.deepEqual(c.make().status(), { can: true, auto: false, state: 'failed', version: '1.3.9', code: 'HASH_MISMATCH' });
}
// Why a download failed is said: the reason is inside "fetch failed".
{
  const down = () => { throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('getaddrinfo ENOTFOUND example.invalid'), { code: 'ENOTFOUND' }) }); };
  const c = fresh({ fetchImpl: down });
  const r = await c.up.check();
  assert.equal(r.code, 'NET_ENOTFOUND');
  assert.ok(c.calls.log.some((m) => m.includes('NET_ENOTFOUND') && m.includes('fetch failed (ENOTFOUND)')), c.calls.log.join('\n'));
  // The same while the build itself is downloading: the list is read, the download is not.
  let n2 = 0;
  const d = fresh({ fetchImpl: (...a) => (++n2 === 1 ? fetch(...a) : down()) });
  const r2 = await d.up.apply();
  assert.equal(r2.code, 'NET_ENOTFOUND');
  assert.equal(d.up.status().code, 'NET_ENOTFOUND');
  assert.ok(d.calls.log.some((m) => /not installed \(NET_ENOTFOUND\): fetch failed \(ENOTFOUND\)\. The Bridge/.test(m)), 'one period, and the reason');
  d.untouched();
}
// The download cannot be written (its file is taken): the connection is not left open.
{
  const T = Date.now();
  const c = fresh({ now: () => T });
  fs.writeFileSync(`${c.target}.new-${process.pid}${T}`, 'in the way');
  srv.slow = true;
  const r = await c.up.apply();
  assert.equal(r.code, 'EEXIST');
  for (let i = 0; i < 50 && srv.closedEarly === 0; i++) await new Promise((r2) => setTimeout(r2, 20));
  assert.equal(srv.closedEarly, 1, 'the download was hung up on');
  assert.deepEqual(fs.readFileSync(c.target), OLD);
}

// ── The state file that cannot be read ──────────────────────────────────────
// It may hold the newest version this computer has seen. Only "there is no
// file" is an empty state.
{
  // Not a state file (damaged): nothing installs by itself, and it is left alone.
  const c = fresh({ autoDefault: true });
  fs.writeFileSync(c.stateFile, '{"highestSeen":"1.');
  const r = await c.up.tick();
  assert.equal(r.code, 'STATE_UNREADABLE');
  assert.deepEqual(srv.hits, { list: 1, dl: 0 }, 'it looks whether a newer build exists, and downloads nothing');
  assert.equal(fs.readFileSync(c.stateFile, 'utf8'), '{"highestSeen":"1.', 'not written over');
  assert.equal(c.calls.log.filter((m) => m.includes('cannot be used')).length, 1, 'said once, not on every look');
  c.untouched();
  // Such a file never heals, so it is said at once, as a failure: Pinako then
  // offers "Try again", the one press that replaces it. (Before 2026-12-13 it
  // said "none", and every automatic update stopped for good, silently.)
  assert.deepEqual(c.up.status(), { can: true, auto: true, state: 'failed', version: '1.3.9', code: 'STATE_UNREADABLE' });
  await c.up.tick();
  assert.deepEqual(srv.hits, { list: 1, dl: 0 }, 'a later tick answers from what it looked at');
  // The person's own "Update now" goes on past it (what it held is lost either
  // way), and replaces it.
  assert.equal((await c.up.apply()).installed, true);
  assert.equal(c.state().installed.version, '1.3.9');
  assert.equal(c.up.status().state, 'installed');

  // Damaged, and nothing newer on offer: nothing to press, so nothing is said.
  const e = fresh({ autoDefault: true });
  srv.list = listFor({ version: '1.3.7' });
  fs.writeFileSync(e.stateFile, 'not json');
  assert.equal((await e.up.tick()).code, 'STATE_UNREADABLE');
  assert.equal(srv.hits.list, 1);
  assert.equal(e.up.status().state, 'none');
  e.untouched();

  // There but unreadable (here: a folder where the file should be). Not even
  // "Update now" goes on: the newest version seen may be in there, and an empty
  // one would let a replayed older list through. The person is told why.
  const d = fresh({ autoDefault: true });
  fs.mkdirSync(d.stateFile, { recursive: true });
  assert.equal((await d.up.tick()).code, 'STATE_UNREADABLE');
  const r2 = await d.up.apply();
  assert.equal(r2.code, 'STATE_UNREADABLE');
  assert.deepEqual(d.up.status(), { can: true, auto: true, state: 'failed', version: '', code: 'STATE_UNREADABLE' });
  assert.deepEqual(srv.hits, { list: 0, dl: 0 }); d.untouched();
  assert.equal(fs.statSync(d.stateFile).isDirectory(), true, 'left as it is');
  fs.rmdirSync(d.stateFile);
}

// ── Never backwards, when another Bridge process saw a newer list meanwhile ──
{
  // While this process fetched the list, another one was shown 1.4.0 and wrote
  // it down. The 1.3.9 just fetched is now a step back: refused, not installed.
  let c = null;
  c = fresh({ fetchImpl: async (...a) => {
    const res = await fetch(...a);
    if (String(a[0]).endsWith('/list.json')) c.setState((s) => { s.highestSeen = '1.4.0'; });
    return res;
  } });
  await refused(c, 'ROLLBACK', { list: true });
  assert.equal(srv.hits.dl, 0);
  assert.equal(c.state().highestSeen, '1.4.0', 'the newer one stays the newest seen');
  assert.equal(c.state().available, undefined);
}

// ── The switch lives in a file of its own ───────────────────────────────────
{
  // A damaged notes file, replaced by "Update now", does not bring automatic
  // updates back: the switch was never in it.
  const c = fresh({ autoDefault: true });
  c.up.setAuto(false);
  fs.writeFileSync(c.stateFile, 'not json');
  assert.equal((await c.up.apply()).installed, true);
  assert.equal(c.up.status().auto, false);
  assert.equal(c.make().status().auto, false, 'every Bridge process still reads "off"');
  // Nor does any other process's write of the notes (a check, a failure).
  const other = c.make();
  c.setState((s) => { delete s.lastCheckAt; });
  await other.check();
  assert.equal(c.make().status().auto, false);

  // A switch file that does not say a plain true or false is "off" for anything automatic.
  const d = fresh({ autoDefault: true });
  fs.writeFileSync(d.switchFile, '{"auto":"false"}');
  assert.equal(d.up.status().auto, false, '"false" in quotes is not "on"');
  await d.up.tick(); await d.up.tick();
  assert.equal(srv.hits.dl, 0); d.untouched();
  assert.equal(d.up.status().state, 'available');
  assert.equal(d.calls.log.filter((m) => m.includes(SWITCH) && m.includes('cannot be used')).length, 1, 'said once');
  // The person's own word replaces it.
  d.up.setAuto(true);
  assert.equal(d.sw().auto, true);
  assert.equal((await d.up.tick()).installed, true);

  // It cannot be written just now: an "off" holds in this process at once, but
  // Pinako is shown what is saved, and it is written on a later try.
  let clock = Date.now();
  const e = fresh({ autoDefault: true, now: () => clock });
  blockWrites(e.switchFile);
  e.up.setAuto(false);
  assert.equal(e.sw(), null, 'not saved');
  assert.equal(e.up.status().auto, true, 'Pinako is not told "off" as if it were saved');
  assert.ok(e.calls.log.some((m) => m.includes('could not be saved')));
  await e.up.tick();
  assert.equal(srv.hits.dl, 0, 'but nothing installs by itself in this process'); e.untouched();
  assert.equal(e.up.retrySwitch(), false, 'still blocked');
  unblockWrites(e.switchFile);
  assert.equal(e.up.retrySwitch(), true);
  assert.equal(e.sw().auto, false);
  assert.equal(e.up.status().auto, false);
  assert.equal(e.make().status().auto, false);

  // An "on" that cannot be saved is not kept: nothing turns on, and it never
  // lands later (the person saw the box go back to "off"; a choice made since,
  // in another browser, must not be written over by it).
  const f = fresh({ now: () => clock });
  f.up.setAuto(false);
  blockWrites(f.switchFile);
  clock += 1000;
  f.up.setAuto(true);
  assert.ok(f.calls.log.some((m) => m.includes('(on) could not be saved') && m.includes('not kept')));
  await f.up.tick();
  assert.equal(srv.hits.dl, 0); f.untouched();
  assert.equal(f.up.status().auto, false);
  unblockWrites(f.switchFile);
  assert.equal(f.up.retrySwitch(), true, 'nothing is left to write');
  assert.equal(f.sw().auto, false, 'the unsaved "on" never lands');

  // An unsaved "off" gives way only to a choice saved since, judged by what the
  // switch file says, never by the clock: here the clock is set back an hour,
  // so the saved "on" looks newer than the "off", and the "off" still holds.
  const g = fresh({ autoDefault: true, now: () => clock });
  g.up.setAuto(true);
  blockWrites(g.switchFile);
  clock -= 3600_000;
  g.up.setAuto(false);
  await g.up.tick();
  assert.equal(srv.hits.dl, 0, 'the unsaved "off" holds'); g.untouched();
  // Another browser saves "on" since: that one stands, and is not written over.
  unblockWrites(g.switchFile);
  clock += 1000;
  g.make().setAuto(true);
  assert.equal(g.up.retrySwitch(), true);
  assert.equal(g.sw().auto, true, 'the choice saved since stands');
  assert.equal(g.sw().at, clock);
  assert.ok(g.calls.log.some((m) => m.includes('has been saved since: that one stands')));

  // A switch file that has gone missing, or no longer says on or off, is
  // nobody's choice: the unsaved "off" holds over it (never the default, "on"),
  // and is written as soon as it can be.
  const h = fresh({ autoDefault: true });
  h.up.setAuto(true);
  blockWrites(h.switchFile);
  h.up.setAuto(false);
  fs.unlinkSync(h.switchFile);
  await h.up.tick();
  assert.equal(srv.hits.dl, 0, 'the unsaved "off" holds when the switch file is gone'); h.untouched();
  assert.equal(h.up.status().auto, true, 'Pinako is still shown what is saved: nothing, so the default');
  fs.writeFileSync(h.switchFile, '{"auto":');
  await h.up.tick();
  assert.equal(srv.hits.dl, 0, 'and when it no longer says on or off'); h.untouched();
  assert.ok(!h.calls.log.some((m) => m.includes('has been saved since')), 'neither was anybody\'s choice');
  unblockWrites(h.switchFile);
  assert.equal(h.up.retrySwitch(), true);
  assert.equal(h.sw().auto, false, 'the "off" is saved once it can be');
}

// ── A short write is finished, never renamed in half done ──────────────────
{
  const c = fresh();
  const real = fs.writeSync;
  let cut = false;
  fs.writeSync = (fd, buf, off, len, ...rest) => {
    if (!cut && typeof buf !== 'string' && len > 4) { cut = true; return real(fd, buf, off, 4); }
    return real(fd, buf, off, len, ...rest);
  };
  try { c.up.setAuto(false); } finally { fs.writeSync = real; }
  assert.equal(cut, true, 'the first write was cut short');
  assert.equal(c.sw() && c.sw().auto, false, 'and the whole file was written');
}

// ── What this process knows, when the shared notes cannot keep it ───────────
{
  // A failure seen here is not the news once another process found a newer version.
  const c = fresh();
  srv.body = Buffer.from(NEW); srv.body[11] ^= 1;
  await refused(c, 'HASH_MISMATCH');
  srv.list = listFor({ version: '1.3.10' });
  srv.body = NEW;
  await c.make().check({ force: true });
  assert.deepEqual(c.up.status(), { can: true, auto: false, state: 'available', version: '1.3.10' });

  // Notes that can be read but not written: a failing build is not fetched
  // again on every hourly tick, nor the list.
  const d = fresh({ autoDefault: true });
  blockWrites(d.stateFile);
  srv.body = Buffer.from(NEW); srv.body[13] ^= 1;
  assert.equal((await d.up.tick()).code, 'HASH_MISMATCH');
  assert.deepEqual(srv.hits, { list: 2, dl: 1 });
  assert.deepEqual(d.state(), {}, 'nothing could be written');
  await d.up.tick(); await d.up.tick();
  assert.deepEqual(srv.hits, { list: 2, dl: 1 }, 'held back by what this process remembers');
  d.untouched();
  unblockWrites(d.stateFile);

  // Nor does it forget the newest version it has seen: a replayed older list
  // (still newer than the running build) is a step back, not an install.
  const e = fresh();
  blockWrites(e.stateFile);
  srv.list = listFor({ version: '1.4.0' });
  assert.equal((await e.up.check({ force: true })).update.version, '1.4.0');
  assert.deepEqual(e.state(), {}, 'nothing could be written');
  srv.list = listFor({ version: '1.3.9' });
  await refused(e, 'ROLLBACK', { list: true });
  unblockWrites(e.stateFile);

  // And what the notes could not take goes in with the next thing they can
  // take, so it outlives this process. Here the notes cannot be written while
  // the list (1.4.0) is read, and can again by the time the build fails.
  let g = null;
  let blocked = true;
  g = fresh({ fetchImpl: (...a) => {
    if (blocked && String(a[0]).includes('/dl/')) { blocked = false; unblockWrites(g.stateFile); }
    return fetch(...a);
  } });
  blockWrites(g.stateFile);
  srv.list = listFor({ version: '1.4.0' });
  srv.body = Buffer.from(NEW); srv.body[17] ^= 1;
  assert.equal((await g.up.apply()).code, 'HASH_MISMATCH');
  assert.equal(blocked, false);
  assert.equal(g.state().lastError.version, '1.4.0', 'the failure is written down');
  assert.equal(g.state().highestSeen, '1.4.0', 'and with it the newest version seen');
  // A Bridge started afterwards remembers nothing itself: the notes hold it back.
  srv.list = listFor({ version: '1.3.9' });
  srv.body = NEW;
  const later = g.make();
  assert.equal((await later.apply()).code, 'ROLLBACK');
  assert.equal(srv.hits.dl, 1, 'the replayed older build is not fetched');
}

// ── A check that ends late does not wipe what an install is doing ───────────
{
  let slowFirst = true;
  const c = fresh({ timings: { downloadIdleMs: 400 }, fetchImpl: async (...a) => {
    if (slowFirst && String(a[0]).endsWith('/list.json')) { slowFirst = false; await sleep(250); }
    return fetch(...a);
  } });
  srv.slow = true;               // the download starts and then hangs
  const looking = c.up.check();
  await sleep(20);
  assert.equal(c.up.isBusy(), false);
  const installing = c.up.apply();
  for (let i = 0; i < 100 && c.up.status().state !== 'downloading'; i++) await sleep(10);
  assert.equal(c.up.isBusy(), true, 'busy while it downloads: the host must not end the process now');
  await looking;
  assert.equal(c.up.status().state, 'downloading', 'the late check left the download\'s phase alone');
  assert.equal((await installing).code, 'DOWNLOAD_TIMEOUT');
  assert.equal(c.up.isBusy(), false);
  c.untouched();
}

// ── The quiet moment (update/quiet.js, and what host.js hands it) ───────────
{
  const q = (o) => bridgeIsQuiet({ now: 100_000, lastActivityAt: 0, quietMs: 60_000, ...o });
  assert.equal(q({}), true);
  assert.equal(q({ lastActivityAt: 50_000 }), false, 'asked something less than a minute ago');
  assert.equal(q({ updaterBusy: true }), false, 'its own download or check is under way');
  assert.equal(q({ pendingEdits: 1 }), false);
  assert.equal(q({ httpInFlight: 1 }), false);
  assert.equal(q({ extPendingWork: true }), false);
  assert.equal(q({ relayExpiries: [90_000, 100_001] }), false, 'a relayed request not answered yet');
  assert.equal(q({ relayExpiries: new Map([['a', 90_000]]).values() }), true, 'one whose wait is over does not count');
  // host.js hands it the real facts, the relayed requests and the updater's busy included.
  const host = fs.readFileSync(new URL('../host.js', import.meta.url), 'utf8');
  const body = host.slice(host.indexOf('function _bridgeIsQuiet()'), host.indexOf('let _selfUpdateLeaving'));
  for (const fact of ['_updater.isBusy()', 'pendingEdits.size', '_httpInFlight', '_extHasPendingWork()', 'relayedHere.values()', '_lastBridgeActivityAt', 'UPDATE_TIMING.quietMs']) {
    assert.ok(body.includes(fact), `_bridgeIsQuiet hands over ${fact}`);
  }
}

// ── The switch, flipped off while an automatic update is under way ──────────
{
  // During the download: the download stops.
  let c = fresh({ autoDefault: true });
  srv.slow = true;
  let flipped = false;
  c = { ...c, up: c.make({ onChange: () => { if (!flipped && c.up.status().progress > 0) { flipped = true; c.up.setAuto(false); } } }) };
  let r = await c.up.tick();
  assert.equal(flipped, true);
  assert.deepEqual(r, { ok: true, installed: false, reason: 'SWITCHED_OFF' });
  c.untouched();
  assert.equal(c.state().lastError, undefined, 'not a failure');
  assert.equal(c.up.status().state, 'available');
  assert.equal(c.up.status().auto, false);
  for (let i = 0; i < 50 && srv.closedEarly === 0; i++) await new Promise((r2) => setTimeout(r2, 20));
  assert.equal(srv.closedEarly, 1, 'the download was stopped, not left to finish');

  // Just before the download begins: it does not begin.
  c = fresh({ autoDefault: true });
  flipped = false;
  c = { ...c, up: c.make({ onChange: () => { if (!flipped && c.up.status().state === 'downloading') { flipped = true; c.up.setAuto(false); } } }) };
  r = await c.up.tick();
  assert.deepEqual(r, { ok: true, installed: false, reason: 'SWITCHED_OFF' });
  assert.equal(srv.hits.dl, 0);
  c.untouched();

  // By another Bridge process (the other browser's), after the download: checked
  // again at the last moment before the swap.
  let other = null;
  c = fresh({ autoDefault: true, selfTest: async () => { other.setAuto(false); } });
  other = c.make();
  r = await c.up.tick();
  assert.deepEqual(r, { ok: true, installed: false, reason: 'SWITCHED_OFF' });
  c.untouched();
  assert.equal(c.state().installed, undefined);

  // A try the person asked for is theirs: the switch does not stop it.
  c = fresh({ selfTest: async () => { other.setAuto(false); } });
  other = c.make();
  assert.equal((await c.up.apply()).installed, true);

  // "Update now" pressed while an automatic try is running makes that try theirs.
  let pressed = null;
  c = fresh({ autoDefault: true, selfTest: async () => { pressed = await c.up.apply(); other.setAuto(false); } });
  other = c.make();
  r = await c.up.tick();
  assert.equal(pressed.code, 'BUSY');
  assert.equal(r.installed, true);
  assert.deepEqual(fs.readFileSync(c.target), NEW);
}

// ── A full start before the swap, not only --diag ───────────────────────────
// --diag ends early in the program; a build that passed it and then died at a
// normal start would take every Bridge that installed it down at once.
{
  // In the updater: after --diag, on the checked file, before the swap.
  const c = fresh();
  assert.equal((await c.up.apply()).installed, true);
  assert.equal(c.calls.startTest.length, 1);
  assert.deepEqual(c.calls.startTest[0].bytes, NEW, 'the file that was checked');
  assert.equal(c.calls.startTest[0].after, 1, 'after --diag');
  // A build that does not come up is refused, and the old program stays.
  const d = fresh({ startTest: async () => { const e = new Error('The new build ended while starting (exit 1).'); e.code = 'SELF_TEST_FAILED'; throw e; } });
  await refused(d, 'SELF_TEST_FAILED');

  // The real one. A program that ends at once, and one that never answers
  // (stopped when the time is up): both refused.
  await assert.rejects(runStartTest(process.execPath, 10_000, { args: ['-e', 'process.exit(3)'] }), (e) => e.code === 'SELF_TEST_FAILED' && /exit 3/.test(e.message));
  // A file that is not a program at all (Windows refuses it on the spot).
  const junk = path.join(root, 'not-a-program.exe');
  fs.writeFileSync(junk, 'not a program');
  await assert.rejects(runStartTest(junk, 5000), { code: 'SELF_TEST_FAILED' });
  let mute = null;
  const keep = (file, args, o) => { mute = spawn(file, args, o); return mute; };
  await assert.rejects(runStartTest(process.execPath, 1500, { args: ['-e', 'setInterval(() => {}, 1000)'], spawnImpl: keep }), (e) => e.code === 'SELF_TEST_FAILED' && /did not come up/.test(e.message));
  assert.ok(mute.exitCode !== null || mute.signalCode !== null, 'and it was stopped');

  // A managed network that sends web requests through a proxy (NODE_USE_ENV_PROXY
  // with HTTP_PROXY, read when Node starts, so in a process of its own): the
  // question to the started copy is asked directly, never through the proxy.
  {
    const updaterUrl = new URL('../update/updater.js', import.meta.url).href;
    const fake = "require('http').createServer((q, s) => s.end('{\"ok\":true}')).listen(Number(process.env.PINAKO_MCP_PORT), '127.0.0.1')";
    const script = `import { runStartTest } from ${JSON.stringify(updaterUrl)};
      await runStartTest(process.execPath, 15000, { args: ['-e', ${JSON.stringify(fake)}] });
      console.log('came up');`;
    const dead = 'http://127.0.0.1:9';
    const p = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8', timeout: 60_000,
      env: { ...process.env, NODE_USE_ENV_PROXY: '1', HTTP_PROXY: dead, http_proxy: dead, NO_PROXY: '', no_proxy: '' },
    });
    assert.equal(p.status, 0, p.stderr);
    assert.match(p.stdout, /came up/);
  }

  // The Bridge itself, from source: it comes up. It is started with no PINAKO_
  // setting but its port (a test trust file would point it at the real
  // program), with every folder it keeps things in inside a throwaway folder,
  // which is gone afterwards.
  const HOST_JS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'host.js');
  const was = process.env.PINAKO_UPDATE_TEST_TRUST;
  process.env.PINAKO_UPDATE_TEST_TRUST = path.join(root, 'must-not-be-read.json');
  let seen = null;
  const watch = (file, args, o) => { seen = o; return spawn(file, args, o); };
  try {
    await runStartTest(process.execPath, 45_000, { args: [HOST_JS], spawnImpl: watch });
  } finally {
    if (was === undefined) delete process.env.PINAKO_UPDATE_TEST_TRUST; else process.env.PINAKO_UPDATE_TEST_TRUST = was;
  }
  assert.deepEqual(Object.keys(seen.env).filter((k) => /^PINAKO_/i.test(k)), ['PINAKO_MCP_PORT']);
  for (const k of ['APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'HOME']) assert.equal(seen.env[k], seen.cwd, k);
  assert.ok(path.basename(seen.cwd).startsWith('pinako-start-test-') && !fs.existsSync(seen.cwd), 'the throwaway folder is gone');
}

// ── The new build must be the same kind of build ────────────────────────────
{
  const out = (text) => (file, args, o, cb) => cb(null, text);
  const good = 'node: v22\npackaged: yes\nversion: 1.3.9\nupdate-trust: production (line 1)\n';
  assert.equal(trustLineOf(PRODUCTION_TRUST), 'update-trust: production (line 1)');
  assert.equal(trustLineOf(trust), 'update-trust: TEST');
  await runSelfTest('x', '1.3.9', 1000, trustLineOf(PRODUCTION_TRUST), out(good));
  // A test build offered to a released Bridge: refused, whatever the list says.
  const testBuild = good.replace('production (line 1)', 'TEST');
  await assert.rejects(runSelfTest('x', '1.3.9', 1000, trustLineOf(PRODUCTION_TRUST), out(testBuild)), { code: 'SELF_TEST_FAILED' });
  // Another line's build, an old build that prints no such line, the wrong version, one that does not start.
  await assert.rejects(runSelfTest('x', '1.3.9', 1000, trustLineOf(PRODUCTION_TRUST), out(good.replace('line 1', 'line 2'))), { code: 'SELF_TEST_FAILED' });
  await assert.rejects(runSelfTest('x', '1.3.9', 1000, trustLineOf(PRODUCTION_TRUST), out('version: 1.3.9\n')), { code: 'SELF_TEST_FAILED' });
  await assert.rejects(runSelfTest('x', '1.3.8', 1000, trustLineOf(PRODUCTION_TRUST), out(good)), { code: 'SELF_TEST_FAILED' });
  await assert.rejects(runSelfTest('x', '1.3.9', 1000, trustLineOf(PRODUCTION_TRUST), (f, a, o, cb) => cb(new Error('ENOENT'))), { code: 'SELF_TEST_FAILED' });
  // The updater hands the check the line for ITS OWN trust.
  let asked = null;
  const c = fresh({ selfTest: async (file, version, ms, line) => { asked = line; } });
  await c.up.apply();
  assert.equal(asked, 'update-trust: TEST');
}

// ── An update cut off half way ──────────────────────────────────────────────
{
  // Between the two renames: no program at the path, the working one under its
  // ".old-" name. Cleaning up must not delete the only program there is...
  let clock = Date.now();
  const c = fresh({ now: () => clock });
  const aside1 = `${c.target}.old-1000`, aside2 = `${c.target}.old-2000`;
  fs.writeFileSync(aside1, 'an older one');
  fs.renameSync(c.target, aside2);
  c.up.cleanOldCopies();
  assert.deepEqual(c.names(), ['svc.exe.old-1000', 'svc.exe.old-2000']);
  // ...and not at the first look: an installer's own swap leaves the path empty
  // for a moment too, and putting the old program back then would undo it.
  assert.equal(c.up.recover(), false);
  clock += 10_000;
  assert.equal(c.up.recover(), false, 'empty for 10 seconds: still maybe an installer');
  assert.equal(fs.existsSync(c.target), false);
  // ...and not while someone is in the middle of a swap (a live lock).
  clock += 6_000;
  const lock = path.join(path.dirname(c.stateFile), LOCK);
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now() }));
  assert.equal(c.up.recover(), false);
  assert.equal(fs.existsSync(c.target), false);
  fs.unlinkSync(lock);
  // Empty for over 15 seconds, nobody swapping: the newest copy is put back.
  assert.equal(c.up.recover(), true);
  assert.deepEqual(fs.readFileSync(c.target), OLD);
  assert.deepEqual(c.names(), ['svc.exe', 'svc.exe.old-1000']);
  assert.equal(fs.existsSync(lock), false);
  assert.equal(c.up.recover(), false, 'nothing to do when the program is there');
  // An installer: empty at one look, its new program there at the next. Nothing
  // is put back, and the next gap starts the count again.
  fs.renameSync(c.target, aside2);
  assert.equal(c.up.recover(), false);
  fs.writeFileSync(c.target, NEW);
  clock += 20_000;
  assert.equal(c.up.recover(), false);
  fs.unlinkSync(c.target);
  clock += 20_000;
  assert.equal(c.up.recover(), false, 'a new gap: the first look again');
  assert.equal(fs.existsSync(c.target), false);
  // A tick does it too, before anything else.
  clock += 20_000;
  await c.up.tick();
  assert.deepEqual(fs.readFileSync(c.target), OLD);

  // A swap that fails AND cannot put the old program back: it is put back anyway.
  const d = fresh({ swap: (file, staged) => {
    fs.renameSync(file, `${file}.old-3000`);
    fs.unlinkSync(staged);
    throw Object.assign(new Error('EPERM: locked; could not put the old file back'), { code: 'EPERM' });
  } });
  await refused(d, 'EPERM');
}

// ── The notes are kept per release line and per kind of build ───────────────
{
  assert.deepEqual(stateNames(PRODUCTION_TRUST), { state: 'bridge-update-1.json', switch: 'bridge-update-1.switch.json', lock: 'bridge-update-1.lock' });
  assert.deepEqual(stateNames({ ...PRODUCTION_TRUST, line: 2 }), { state: 'bridge-update-2.json', switch: 'bridge-update-2.switch.json', lock: 'bridge-update-2.lock' });
  assert.deepEqual(stateNames(trust), { state: 'bridge-update-test-1.json', switch: 'bridge-update-test-1.switch.json', lock: 'bridge-update-test-1.lock' });
  // A test build that has seen 1.9.0 leaves a released Bridge in the same
  // folder free to take 1.3.9.
  const c = fresh();
  await c.up.check();
  c.setState((s) => { s.highestSeen = '1.9.0'; });
  const real = c.make({ trust: { ...trust, test: false, hosts: [], manifestUrls: trust.manifestUrls } });
  assert.equal(real.status().state, 'none', 'it reads its own notes, not the test build\'s');
}

// ── The Windows signer rule ─────────────────────────────────────────────────
{
  const pin = [{ eku: '1.3.6.1.4.1.311.97.9.9', rootThumbprint: 'aabbcc' }];
  const found = { status: 'Valid', ekus: ['1.3.6.1.5.5.7.3.3', '1.3.6.1.4.1.311.97.9.9'], root: 'AABBCC' };
  assert.equal(signerMatches(found, pin), true);
  assert.equal(signerMatches({ ...found, status: 'NotSigned' }, pin), false);
  assert.equal(signerMatches({ ...found, status: 'HashMismatch' }, pin), false);
  assert.equal(signerMatches({ ...found, ekus: ['1.3.6.1.5.5.7.3.3'] }, pin), false, 'validly signed by someone else');
  assert.equal(signerMatches({ ...found, root: 'DDEEFF' }, pin), false, 'the right number under another root');
  assert.equal(signerMatches(found, []), false);
  assert.equal(signerMatches(found, [{ eku: '', rootThumbprint: '' }]), false);
  assert.equal(signerMatches(null, pin), false);
  // Windows cannot be asked: refused, never waved through.
  const dead = (file, args, o, cb) => cb(new Error('no powershell'));
  assert.equal((await checkWindowsSignature('x', pin, { run: dead })).code, 'SIGNATURE_UNREADABLE');
  const junk = (file, args, o, cb) => cb(null, 'not json');
  assert.equal((await checkWindowsSignature('x', pin, { run: junk })).code, 'SIGNATURE_UNREADABLE');
  // Signed by Pinako but without a timestamp: Valid today, not in three days
  // when the certificate has run out. The release side refuses it
  // (requireTimestamp); an installed Bridge goes by what Windows says now.
  const says = (o) => (file, args, opts, cb) => cb(null, JSON.stringify({ status: 'Valid', ekus: found.ekus, root: 'AABBCC', ...o }));
  assert.equal((await checkWindowsSignature('x', pin, { run: says({ timestamped: false }) })).ok, true);
  assert.equal((await checkWindowsSignature('x', pin, { run: says({ timestamped: false }), requireTimestamp: true })).code, 'CODE_SIGNATURE_NOT_TIMESTAMPED');
  assert.equal((await checkWindowsSignature('x', pin, { run: says({}), requireTimestamp: true })).code, 'CODE_SIGNATURE_NOT_TIMESTAMPED', 'no word about it is not a yes');
  assert.equal((await checkWindowsSignature('x', pin, { run: says({ timestamped: true }), requireTimestamp: true })).ok, true);
  // A revoked signing certificate says so, even where Windows still calls the file Valid.
  assert.equal((await checkWindowsSignature('x', pin, { run: says({ root: '', faults: ['Revoked'] }) })).code, 'CODE_SIGNATURE_REVOKED');
  assert.equal((await checkWindowsSignature('x', pin, { run: says({ root: '', faults: 'Revoked' }) })).code, 'CODE_SIGNATURE_REVOKED', 'one fault comes as a bare string');
  // PowerShell is started by its full path, never by a bare name.
  let sawProgram = '';
  await readWindowsSignature('x', { run: (file, args, o, cb) => { sawProgram = file; cb(null, '{}'); } });
  assert.ok(path.isAbsolute(sawProgram) && /powershell\.exe$/i.test(sawProgram));
  // The file's path is never part of the command text.
  let sawArgs = null, sawEnv = null;
  await readWindowsSignature('C:\\a b\\"; calc; ".exe', { run: (file, args, o, cb) => { sawArgs = args; sawEnv = o.env; cb(null, '{"status":"NotSigned","ekus":[],"root":""}'); } });
  assert.equal(sawArgs.join(' ').includes('calc'), false);
  assert.equal(sawEnv.PINAKO_UPDATE_SIG_FILE, 'C:\\a b\\"; calc; ".exe');
  // The chain that names the root is built with the certificates the signature
  // carries, and counts only when Windows trusts it. Without the carried ones, a
  // computer that cannot reach Microsoft's certificate servers refused every
  // signed update (CODE_SIGNER_WRONG; Windows Sandbox with no network,
  // 2026-12-14). Only a computer like that shows the difference live, so the
  // script is held to it here.
  {
    const src = fs.readFileSync(new URL('../update/authenticode.js', import.meta.url), 'utf8');
    assert.match(src, /\$carried\.Import\(\$env:PINAKO_UPDATE_SIG_FILE\)/, 'the signature\'s own certificates are read');
    assert.match(src, /ChainPolicy\.ExtraStore\.AddRange\(\$carried\)/, 'and offered to the chain');
    assert.match(src, /if \(\$faults\.Count -eq 0 -and /, 'a root counts only from a chain with no fault');
    assert.match(src, /RevocationMode = 'Online'/, 'a revoked signing certificate is looked for');
    const allowed = /\$allowed = @\(([^)]*)\)/.exec(src);
    assert.ok(allowed, 'the faults a sound chain may have are listed');
    const names = allowed[1].split(',').map((s) => s.trim().replace(/'/g, ''));
    assert.deepEqual(names.sort(), ['CtlNotTimeValid', 'NoError', 'NotTimeNested', 'NotTimeValid', 'OfflineRevocation', 'RevocationStatusUnknown'],
      'only the ended three-day life and an unanswered revocation question are allowed; never Revoked, UntrustedRoot, PartialChain or NotSignatureValid');
    const at = (re) => src.search(re);
    assert.ok(at(/\$carried\.Import\(/) < at(/ExtraStore\.AddRange\(/) && at(/ExtraStore\.AddRange\(/) < at(/\$chain\.Build\(/)
      && at(/\$chain\.Build\(/) < at(/\$faults = /),
      'read, offered, built, THEN judged: offered after the build they change nothing');
  }
  // The real thing, where there is a signed program to ask about (this node).
  if (process.platform === 'win32') {
    const real = await readWindowsSignature(process.execPath);
    assert.ok(real, 'Windows answered about this node (no answer is a failure here, never a skip)');
    if (real.status === 'Valid') {
      assert.ok(real.ekus.includes('1.3.6.1.5.5.7.3.3') && real.root, 'Windows names the signer');
      assert.equal((await checkWindowsSignature(process.execPath, [{ eku: '1.3.6.1.5.5.7.3.3', rootThumbprint: real.root }])).ok, true);
      assert.equal((await checkWindowsSignature(process.execPath, pin)).code, 'CODE_SIGNER_WRONG');
    } else {
      console.log(`  (this node is not code-signed, so the live Windows check was skipped: ${real ? real.status : 'no answer'})`);
    }
    const plain = path.join(root, 'plain.exe');
    fs.writeFileSync(plain, 'not a program');
    assert.equal((await checkWindowsSignature(plain, pin)).code, 'CODE_SIGNATURE_BAD');
  }
}

// ── HTTPS behind a virus scanner or company proxy ───────────────────────────
// Such a product re-signs HTTPS with a root it put in the computer's own list.
// The Bridge adds that list to Node's, once, before the first check.
{
  let set = null;
  const fake = (lists) => ({ getCACertificates: (which) => lists[which].slice(), setDefaultCACertificates: (c) => { set = c; } });
  assert.equal(trustSystemCertificates(fake({ default: ['a', 'b'], system: ['b', 'c'] })), 1);
  assert.deepEqual(set, ['a', 'b', 'c'], "Node's own list, and the computer's added, each once");
  set = null;
  assert.equal(trustSystemCertificates(fake({ default: ['a'], system: ['a'] })), 0);
  assert.equal(set, null, 'nothing new: nothing changed');
  // A Node too old to read the computer's list (before 24.5): it says so, and changes nothing.
  assert.equal(trustSystemCertificates({ getCACertificates: () => { throw new Error('no'); }, setDefaultCACertificates: () => { set = 1; } }), -1);
  assert.equal(set, null);
  // The real one, on this computer.
  const added = trustSystemCertificates();
  assert.ok(added >= 0, 'this Node can read the computer\'s list');
  const now = new Set(tls.getCACertificates('default'));
  assert.ok(tls.getCACertificates('system').every((c) => now.has(c)), "every certificate the computer trusts is trusted now");
  if (process.platform === 'win32') assert.ok(tls.getCACertificates('system').length > 0, 'Windows has a list');
}

await new Promise((r) => server.close(r));
// Temp folder of this run only; nothing in it is linked anywhere.
fs.rmSync(root, { recursive: true, force: true });
console.log('updater.smoke.js: ok');
