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
import { createUpdater } from '../update/updater.js';
import { readTestTrust } from '../update/trust.js';
import { signerMatches, checkWindowsSignature, readWindowsSignature } from '../update/authenticode.js';
import { makeKeyPair, buildPayload, signPayload } from '../setup/update-release.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pinako-updater-'));
const key = makeKeyPair();
const stranger = makeKeyPair();
const sha = (b) => createHash('sha256').update(b).digest('hex');
const OLD = Buffer.from('the old program');
const NEW = Buffer.from('the new program, version 1.3.9, '.repeat(4000));   // ~128 KB, several chunks

// ── The server: one release list and one download, each swappable per case ──
const srv = { list: null, listStatus: 200, body: NEW, hits: { list: 0, dl: 0 }, redirectTo: null, declare: null, endless: false, sent: 0 };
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
  Object.assign(srv, { list: listFor(), listStatus: 200, body: NEW, redirectTo: null, declare: null, endless: false, sent: 0 });
  srv.hits = { list: 0, dl: 0 };
  const calls = { selfTest: [], changes: 0, log: [] };
  const make = (extra = {}) => createUpdater({
    trust, currentVersion: '1.3.7', targetPath: target, stateDir: path.join(dir, 'state'), platformKey: 'win32-x64',
    log: (m) => calls.log.push(m), onChange: () => { calls.changes++; },
    selfTest: async (file, version) => { calls.selfTest.push({ file, version, bytes: fs.readFileSync(file) }); },
    platform: 'win32',
    ...over, ...extra,
  });
  const names = () => fs.readdirSync(dir).filter((x) => x !== 'state').sort();
  const untouched = () => {
    assert.deepEqual(fs.readFileSync(target), OLD, 'the old program is still the program');
    assert.deepEqual(names(), ['svc.exe'], 'no download left behind');
  };
  const state = () => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'state', 'bridge-update.json'), 'utf8')); } catch (_) { return {}; } };
  return { dir, target, calls, make, up: make(), names, untouched, state };
}
const refused = async (c, code) => {
  const r = await c.up.apply();
  assert.equal(r.ok, false, `refused (${code})`);
  assert.equal(r.code, code);
  c.untouched();
  assert.equal(c.up.status().state, 'failed');
  assert.equal(c.up.status().code, code);
  assert.equal(c.state().lastError.code, code);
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
  assert.deepEqual(c.up.status(), { can: true, auto: false, state: 'installed', version: '1.3.9' });
  assert.deepEqual(c.up.restartPending(), { version: '1.3.9' });
  assert.equal(c.state().installed.version, '1.3.9');
  assert.equal(c.state().installed.from, '1.3.7');
  assert.equal(fs.existsSync(path.join(c.dir, 'state', 'bridge-update.lock')), false, 'the lock is given back');
  assert.ok(c.calls.changes >= 3, 'Pinako is told as it goes');
  // Asked again: it is already in. Nothing is downloaded twice.
  const dl = srv.hits.dl;
  assert.deepEqual(await c.up.apply(), { ok: true, installed: true, version: '1.3.9', already: true });
  assert.equal(srv.hits.dl, dl);

  // THE LOOP GUARD. An old Bridge that starts AFTER that install (an older
  // installer ran since, or the swap was undone) must not end itself for it,
  // again and again: the record is dropped.
  await new Promise((r2) => setTimeout(r2, 5));
  const later = c.make();
  assert.equal(later.restartPending(), null);
  assert.equal(c.state().installed, undefined);
  assert.notEqual(later.status().state, 'installed');
  // The new build cleans up after the old one.
  c.make({ currentVersion: '1.3.9' }).cleanOldCopies();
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
{ const c = fresh(); srv.list = listFor({}, stranger); await refused(c, 'SIGNATURE_BAD'); assert.equal(srv.hits.dl, 0); }
{ const c = fresh(); srv.list = listFor({ line: 2, version: '2.0.0' }); await refused(c, 'WRONG_LINE'); assert.equal(srv.hits.dl, 0); }
{ const c = fresh(); srv.list = listFor({ version: '2.0.0' }); await refused(c, 'WRONG_LINE'); }
{ const c = fresh(); srv.listStatus = 500; await refused(c, 'LIST_HTTP'); }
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
  await refused(c, 'ROLLBACK');
  assert.equal(c.state().highestSeen, '1.3.9');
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
  const lock = path.join(c.dir, 'state', 'bridge-update.lock');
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
  const r = await c.up.tick();
  assert.equal(r.installed, true);
  assert.deepEqual(fs.readFileSync(c.target), NEW);
  // A release that fails is not downloaded again on every tick.
  const d = fresh();
  d.up.setAuto(true);
  srv.body = Buffer.from(NEW); srv.body[5] ^= 1;
  assert.equal((await d.up.tick()).code, 'HASH_MISMATCH');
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
  // The file's path is never part of the command text.
  let sawArgs = null, sawEnv = null;
  await readWindowsSignature('C:\\a b\\"; calc; ".exe', { run: (file, args, o, cb) => { sawArgs = args; sawEnv = o.env; cb(null, '{"status":"NotSigned","ekus":[],"root":""}'); } });
  assert.equal(sawArgs.join(' ').includes('calc'), false);
  assert.equal(sawEnv.PINAKO_UPDATE_SIG_FILE, 'C:\\a b\\"; calc; ".exe');
  // The real thing, where there is a signed program to ask about (this node).
  if (process.platform === 'win32') {
    const real = await readWindowsSignature(process.execPath);
    if (real && real.status === 'Valid') {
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

await new Promise((r) => server.close(r));
// Temp folder of this run only; nothing in it is linked anywhere.
fs.rmSync(root, { recursive: true, force: true });
console.log('updater.smoke.js: ok');
