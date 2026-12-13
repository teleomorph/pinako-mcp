/**
 * update/updater.js
 *
 * The Bridge updates itself: look for a newer build of this release line,
 * download it, check it, and put it where the running program is.
 *
 * THE ORDER, and nothing may be skipped or reordered:
 *   1. Fetch the release list and check its signature (update/manifest.js).
 *      Always a fresh fetch right before a download: what is on disk about an
 *      "available" version is for showing only, never for acting on.
 *   2. Download to a new file beside the program, never over it. More bytes
 *      than the list promised: stop.
 *   3. The file ON DISK must have the size and the SHA-256 the signed list
 *      gave. This is the check that decides.
 *   4. Windows, once releases are signed: it must carry Pinako's code-signing
 *      identity (update/authenticode.js).
 *   5. Run the new file once with --diag: it must start, say it is the version
 *      the list promised, and be the same kind of build as this one (a released
 *      Bridge never takes a test build). Then start it the way the browser does,
 *      on a spare port with a throwaway folder, and it must answer /health
 *      (runStartTest): --diag ends before most of a normal start.
 *   6. Only then: rename the running program aside and the new one into place
 *      (setup/replace-binary.js). The running process keeps running from the
 *      renamed file; whatever starts next gets the new one.
 * Any failure deletes the download, leaves the old program exactly where it
 * was, and is reported. Nothing is ever run that did not pass 1 to 4.
 *
 * AUTOMATIC AND ASKED-FOR TRIES ARE TOLD APART. An automatic try (tick) obeys
 * the person's switch up to the moment of the swap, waits longer after each
 * failure, stays quiet about its first failure, and never installs a version
 * this computer was taken back from. A try the person asked for (apply) does
 * none of that: it runs now and says at once what went wrong.
 *
 * It never restarts anything. host.js decides when this process may end so the
 * new build takes over (a quiet moment; see "Self-update" there).
 *
 * Several Bridge processes can be alive at once (one per browser). They share
 * one small state file and one lock in the Pinako folder, so the list is
 * fetched once per period and one process downloads at a time. The person's
 * on/off switch has a small file of its own, written only when they flip it.
 */

import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import tls from 'node:tls';
import { readManifest, allowedUrl, compareVersions, parseVersion, MAX_MANIFEST_BYTES } from './manifest.js';
import { checkWindowsSignature } from './authenticode.js';
import { trustLineOf } from './trust.js';
import { swapIn, recover as putProgramBack } from '../setup/replace-binary.js';

export const DEFAULT_TIMINGS = Object.freeze({
  checkEveryMs: 12 * 3600_000,    // the list is fetched at most this often, per computer
  retryEveryMs: 30 * 60_000,      // after a fetch that failed
  autoRetryMs: 6 * 3600_000,      // an automatic install that failed waits this long, then 4x, then 12x
  manifestTimeoutMs: 20_000,
  downloadIdleMs: 60_000,         // no bytes for this long: give up
  downloadTotalMs: 30 * 60_000,
  selfTestMs: 90_000,             // a virus scanner can hold a fresh program for a while
  startTestMs: 45_000,            // the full start after it (runStartTest); it has been scanned by then
  lockStaleMs: 45 * 60_000,
  // An installer swapping the program leaves its path empty for a moment (up
  // to a few seconds while a scanner holds the new file). Only a path empty for
  // this long, seen twice, is an update that was cut off.
  recoverAfterMs: 15_000,
});

// 6 hours, a day, three days: a release that keeps failing on one computer is
// about 90 MB a try.
const AUTO_RETRY_STEPS = Object.freeze([1, 4, 12]);

/**
 * An automatic try that fails is not shown the first time (one dropped
 * connection is not news). From this many failures in a row for one version,
 * Pinako is told. A try the person asked for is always shown at once.
 */
export const FAIL_NOTICE_AFTER = 2;

const MAX_REDIRECTS = 5;
const USER_AGENT = 'pinako-ai-bridge-updater';

/**
 * The state file, the person's switch and the lock, named by release line and
 * by kind of build, so a test build's or another line's notes can never make
 * this Bridge refuse a real list (its "newest version seen" would be theirs).
 *
 * The switch has a file of its own, written only when the person flips it:
 * the state file is rewritten whole by every Bridge process for its own
 * reasons (a check, a failure, an install), and none of those may ever carry
 * an old or empty switch back over the person's choice.
 */
export function stateNames(trust) {
  const line = Number.isInteger(trust && trust.line) ? trust.line : 0;
  const tag = `${trust && trust.test === true ? 'test-' : ''}${line}`;
  return { state: `bridge-update-${tag}.json`, switch: `bridge-update-${tag}.switch.json`, lock: `bridge-update-${tag}.lock` };
}

class Refusal extends Error {
  constructor(code, message) { super(message || code); this.code = code; }
}
const refusal = (code, message) => new Refusal(code, message);

const isObj = (o) => !!o && typeof o === 'object' && !Array.isArray(o);
const posInt = (n) => Number.isInteger(n) && n > 0;
const sleepSync = (ms) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch (_) {} };

// What Pinako is shown as the reason: capitals, digits and underscores only.
const cleanCode = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9_]/g, '_').slice(0, 40);

/**
 * Why something failed, as a short code. A failed `fetch` says only "fetch
 * failed"; the real reason (no such host, a certificate this program does not
 * trust, a reset connection) is in its `cause`.
 */
function failureCode(e, fallback) {
  if (e instanceof Refusal) return e.code;
  if (e && typeof e.code === 'string' && e.code) return cleanCode(e.code) || fallback;
  const cause = e && e.cause;
  const why = cause && typeof cause.code === 'string' ? cleanCode(cause.code) : '';
  return why ? `NET_${why}`.slice(0, 40) : fallback;
}
function failureText(e) {
  const msg = (e && e.message) || String(e);
  const cause = e && e.cause;
  const why = cause && (cause.code || cause.message);
  return (why && !msg.includes(String(why))) ? `${msg} (${why})` : msg;
}

// ── The files in the Pinako folder ───────────────────────────────────────────
// A backup or a scanner can hold a file for a moment: reads and the final
// rename are tried three times. { missing } | { text } | { error }.
function readText(file) {
  for (let i = 0; ; i++) {
    try { return { text: fs.readFileSync(file, 'utf8') }; } catch (e) {
      if (e && e.code === 'ENOENT') return { missing: true };
      if (i >= 2) return { error: (e && e.code) || 'it could not be read' };
      sleepSync(25);
    }
  }
}

// A new file beside it, flushed to disk, then renamed over it: a power cut
// leaves the old file or the new one, never an empty one.
function writeFileWhole(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const fd = fs.openSync(tmp, 'w');
    try {
      // Every byte, or nothing is renamed in: a short write must not become the file.
      const buf = Buffer.from(text, 'utf8');
      for (let off = 0; off < buf.length;) {
        const n = fs.writeSync(fd, buf, off, buf.length - off);
        if (!(n > 0)) throw new Error('short write');
        off += n;
      }
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
  } catch (_) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    return false;
  }
  for (let i = 0; ; i++) {
    try { fs.renameSync(tmp, file); return true; } catch (_) {
      if (i >= 2) { try { fs.unlinkSync(tmp); } catch (_) {} return false; }
      sleepSync(25);
    }
  }
}

// The shared state file:
// { lastCheckAt, lastTryAt, highestSeen, available: { version, published },
//   installed: { version, at, from, path, manual },
//   lastError: { code, at, version, count, manual }, skipAuto: { version, at } }
// It lives in the person's own folder and is trusted no further than "what this
// computer last saw": it never decides what is downloaded or run.
//
// ONLY "there is no file" is an empty state. A file that is there and cannot be
// read, or is not a state file, is UNKNOWN: it may hold the newest version this
// computer has seen, so nothing installs by itself and it is not written over.
function readStateFile(file) {
  const r = readText(file);
  if (r.missing) return { kind: 'missing', state: {} };
  if (r.error) return { kind: 'unreadable', state: {}, why: r.error };
  try {
    const o = JSON.parse(r.text);
    if (isObj(o)) return { kind: 'ok', state: o };
  } catch (_) {}
  return { kind: 'garbage', state: {}, why: 'it is not a state file' };
}

const writeStateFile = (file, state) => writeFileWhole(file, JSON.stringify(state));

// The person's switch: { auto: true|false, at }. No file = nobody chose (the
// default). A file that is there but cannot be read, or does not hold a plain
// true or false, is UNKNOWN, and unknown is "off" for anything that would
// install by itself.
// `rev` is what the file said, to tell later whether anyone saved since: the
// text itself, 'missing', or null when it could not be read (no telling).
function readSwitchFile(file) {
  const r = readText(file);
  if (r.missing) return { kind: 'missing', rev: 'missing' };
  if (r.error) return { kind: 'unknown', why: r.error, rev: null };
  try {
    const o = JSON.parse(r.text);
    if (isObj(o) && typeof o.auto === 'boolean') return { kind: 'ok', auto: o.auto, at: Number.isFinite(o.at) ? o.at : 0, rev: r.text };
  } catch (_) {}
  return { kind: 'unknown', why: 'it does not say on or off', rev: r.text };
}

const pidAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
};

// The newer of two versions; '' when neither is one.
function newestOf(a, b) {
  if (!parseVersion(a)) return parseVersion(b) ? b : '';
  if (!parseVersion(b)) return a;
  return compareVersions(a, b) >= 0 ? a : b;
}

const samePath = (a, b, platform) => {
  const norm = (p) => { const r = path.resolve(String(p)); return platform === 'win32' ? r.toLowerCase() : r; };
  return norm(a) === norm(b);
};

function hashFile(file) {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256');
    const s = fs.createReadStream(file);
    s.on('error', reject);
    s.on('data', (c) => h.update(c));
    s.on('end', () => resolve(h.digest('hex')));
  });
}

/**
 * Trust this computer's own list of certificate authorities as well as the one
 * Node carries, for every HTTPS connection this process makes from now on.
 * A virus scanner or a company proxy that re-signs HTTPS puts its own root in
 * the computer's list; with Node's alone, the release list could never be read
 * behind one. Nothing here rests on HTTPS (the list is signed, the file is
 * checked against it), so trusting what the computer trusts gives nothing
 * away. Call once, before the first connection. Returns how many were added,
 * or -1 when this Node cannot (it needs 24.5 or later).
 */
export function trustSystemCertificates(tlsApi = tls) {
  try {
    const now = tlsApi.getCACertificates('default');
    const have = new Set(now);
    const add = tlsApi.getCACertificates('system').filter((c) => !have.has(c));
    if (add.length > 0) tlsApi.setDefaultCACertificates([...now, ...add]);
    return add.length;
  } catch (_) {
    return -1;
  }
}

/**
 * Run the new program once: it must start, name the promised version and, when
 * `trustLine` is given, say that line about what it trusts (update/trust.js
 * trustLineOf). That last check is what keeps a test build out of a released
 * Bridge even if one were ever signed into a real list by mistake.
 */
export function runSelfTest(file, version, timeoutMs, trustLine, run = execFile) {
  return new Promise((resolve, reject) => {
    run(file, ['--diag'], { timeout: timeoutMs, windowsHide: true, encoding: 'utf8', maxBuffer: 64 * 1024 }, (err, stdout) => {
      if (err) return reject(refusal('SELF_TEST_FAILED', `The new build did not start (${err.code || err.message}).`));
      const lines = String(stdout).split(/\r?\n/).map((l) => l.trim());
      if (!lines.includes(`version: ${version}`)) return reject(refusal('SELF_TEST_FAILED', 'The new build is not the version the release list promised.'));
      if (trustLine && !lines.includes(trustLine)) return reject(refusal('SELF_TEST_FAILED', 'The new build is not the kind of build this Bridge takes (a released Bridge never takes a test build).'));
      resolve();
    });
  });
}

/**
 * Start the new program the way the browser does, but on a spare port and with
 * a throwaway folder for everything it keeps, and ask whether it is up
 * (/health). `--diag` ends early in the program, before most of what a normal
 * start does; a build that passed it and then died at a normal start would take
 * every Bridge that installed it down at once. It is stopped as soon as it
 * answers. Nothing the person has is touched: every folder the Bridge keeps
 * things in points into the throwaway folder, the port is its own, and no
 * PINAKO_ setting reaches it but the port (a test's trust file would otherwise
 * point the started copy at the real program). `args` are only for a run
 * from source (`node host.js`).
 */
export async function runStartTest(file, timeoutMs, { args = [], spawnImpl = spawn, freePortImpl = freePort } = {}) {
  const port = await freePortImpl();     // first: a refusal here leaves no folder behind
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pinako-start-test-'));
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^PINAKO_/i.test(k)) env[k] = v;
  Object.assign(env, { APPDATA: home, LOCALAPPDATA: home, USERPROFILE: home, HOME: home, XDG_DATA_HOME: home, XDG_CONFIG_HOME: home, PINAKO_MCP_PORT: String(port) });
  let ended = null;
  let child = null;
  try {
    try {
      child = spawnImpl(file, args, { env, cwd: home, stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
    } catch (e) {
      throw refusal('SELF_TEST_FAILED', `The new build did not start (${e.code || e.message}).`);
    }
    child.on('error', (e) => { ended = e.code || e.message; });
    child.on('exit', (code, signal) => { ended = code === null ? (signal || 'stopped') : `exit ${code}`; });
    const until = Date.now() + timeoutMs;
    for (;;) {
      if (ended !== null) throw refusal('SELF_TEST_FAILED', `The new build ended while starting (${ended}).`);
      if (await answersHealth(port)) return;
      if (Date.now() > until) throw refusal('SELF_TEST_FAILED', 'The new build started but did not come up.');
      await new Promise((r) => setTimeout(r, 250));
    }
  } finally {
    if (child && ended === null) {
      try { child.kill(); } catch (_) {}
      for (let i = 0; i < 50 && ended === null; i++) await new Promise((r) => setTimeout(r, 100));
    }
    // The throwaway folder this function made; nothing in it is linked anywhere.
    for (let i = 0; i < 5; i++) {
      try { fs.rmSync(home, { recursive: true, force: true }); break; } catch (_) { await new Promise((r) => setTimeout(r, 200)); }
    }
  }
}

// A direct connection (node:http, no shared agent). Not fetch: with
// NODE_USE_ENV_PROXY=1 and HTTP_PROXY set (some managed networks), fetch and
// http's shared agent send even 127.0.0.1 to the proxy, which cannot reach it,
// and every update would be refused.
function answersHealth(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/health', agent: false, timeout: 2000 }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { if (body.length < 65_536) body += c; });
      res.on('error', () => resolve(false));
      res.on('end', () => {
        try { resolve(res.statusCode === 200 && JSON.parse(body).ok === true); } catch (_) { resolve(false); }
      });
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(false));
  });
}

// A port nobody is listening on, on this computer only.
function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

/**
 * opts:
 *   trust           update/trust.js (or a test's own)
 *   currentVersion  the running Bridge's version
 *   targetPath      the program file to replace
 *   stateDir        the Pinako folder
 *   platformKey     'win32-x64' ...
 *   log(msg)
 *   autoDefault     install without asking when the person has not chosen (false)
 *   onChange()      called whenever status() would answer differently
 *   Test seams: fetchImpl, selfTest, startTest, checkSignature, swap, now, timings,
 *   platform, startedAt (when this process started)
 */
export function createUpdater(opts) {
  const {
    trust, currentVersion, targetPath, stateDir, platformKey,
    log = () => {},
    autoDefault = false,
    onChange = () => {},
    fetchImpl = (...a) => fetch(...a),
    selfTest = runSelfTest,
    startTest = runStartTest,
    checkSignature = checkWindowsSignature,
    swap = swapIn,
    now = Date.now,
    platform = process.platform,
  } = opts;
  const timings = { ...DEFAULT_TIMINGS, ...(opts.timings || {}) };
  // When THIS PROCESS started, not when this object was made: an old process
  // that is slow to get here must not take itself for one started after an
  // install.
  const startedAt = Number.isFinite(opts.startedAt) ? opts.startedAt : Date.now() - process.uptime() * 1000;
  const names = stateNames(trust);
  const statePath = path.join(stateDir, names.state);
  const switchPath = path.join(stateDir, names.switch);
  const lockPath = path.join(stateDir, names.lock);

  // What THIS process is doing. Everything else is read from the files.
  let phase = 'idle';            // idle | checking | downloading | verifying | failed
  let phaseVersion = '';
  let progress = 0;
  let failCode = '';
  let failShown = false;         // the failure in `phase` is one Pinako is told about
  let busy = false;
  let manualNow = false;         // the try in flight is one the person asked for
  let stopAuto = null;           // ends an automatic download when the switch goes off
  // An "off" set here that could not be written yet: { at, seen }, `seen` being
  // what the switch file said when it was set (its `rev`). Only an "off" is ever
  // kept: an "on" that could not be saved is not, so it can never land later
  // over a choice made since.
  let unsavedOff = null;
  let installedHere = null;      // this process's own install, in case the state file could not take it
  // What this process last learned, kept also when the state file could not
  // take it (a read-only file must not mean a fresh fetch, or a fresh 90 MB
  // download of a failing build, on every tick).
  let memFail = { version: '', count: 0, at: NaN };
  // highestSeen: the newest version any list has shown THIS process. It only
  // grows, so it is always kept, written or not: a notes file that cannot take
  // it must not let a replayed older list through.
  const mem = { checkAt: NaN, tryAt: NaN, available: null, highestSeen: '' };
  let stateTrouble = '';
  let switchTrouble = '';
  let missingSince = null;       // when this process first found no program at the path
  let rolledBackSeen = '';       // a version this computer was taken back from (see restartPending)
  let rolledBackSaved = '';

  function setPhase(next, extra = {}) {
    phase = next;
    if (extra.version !== undefined) phaseVersion = extra.version;
    progress = extra.progress !== undefined ? extra.progress : 0;
    failCode = extra.code || '';
    failShown = extra.shown === true;
    try { onChange(); } catch (_) {}
  }

  // { st, known }. Not known = the file is there and says nothing we can use.
  function loadState() {
    const r = readStateFile(statePath);
    const known = r.kind === 'ok' || r.kind === 'missing';
    if (known) stateTrouble = '';
    else if (stateTrouble !== r.kind) {
      stateTrouble = r.kind;
      log(`[update] ${names.state} cannot be used (${r.why}). Nothing installs by itself until it can, and it is left as it is.`);
    }
    return { st: r.state, known, kind: r.kind };
  }

  /**
   * Change the state file. False when nothing was written. An unreadable file
   * is never written over; one that is not a state file is replaced only by
   * something the person asked for (`person`). `fn` returning false means
   * "nothing to change" (true, nothing written). This is the one place the
   * state file is written from, so the newest version seen goes in here.
   */
  function patchState(fn, { person = false } = {}) {
    const r = loadState();
    if (r.kind === 'unreadable' || (r.kind === 'garbage' && !person)) return false;
    const st = r.st;
    if (fn(st) === false) return true;
    // Every write carries the newest version this process has seen. One the
    // file could not take when it was seen (it could not be written then) goes
    // in with whatever is written next, or it would be forgotten when this
    // process ends, and a replayed older list would pass again.
    const newest = newestOf(st.highestSeen, mem.highestSeen);
    if (newest) st.highestSeen = newest;
    return writeStateFile(statePath, st);
  }

  // ── The person's switch ────────────────────────────────────────────────────
  function readSwitch() {
    const sw = readSwitchFile(switchPath);
    if (sw.kind !== 'unknown') switchTrouble = '';
    else if (switchTrouble !== sw.why) {
      switchTrouble = sw.why;
      log(`[update] ${names.switch} cannot be used (${sw.why}). Until the switch is set again, nothing installs by itself.`);
    }
    return sw;
  }

  /**
   * { saved, effective }. `saved` is what is kept for this computer (what
   * Pinako is shown, and what every Bridge process goes by). `effective` is
   * what THIS process goes by for anything automatic: the saved choice, and
   * also "off" while an "off" set here could not be written yet.
   *
   * The unsaved "off" gives way only to a CHOICE saved since: the switch file
   * says on or off, and not what it said when the "off" was set (another
   * browser's). That is judged by what the file says, never by the clock. A
   * file that has gone missing, or no longer says on or off, is nobody's
   * choice: the "off" holds (it must never be the default, "on", that comes
   * back) and is written over it. A file that cannot be read tells nothing,
   * and the "off" holds; if it could not be read when the "off" was set, the
   * first clear look is the baseline.
   */
  function switchNow() {
    const sw = readSwitch();
    if (unsavedOff && sw.rev !== null) {
      if (unsavedOff.seen === null) unsavedOff.seen = sw.rev;
      else if (sw.kind === 'ok' && sw.rev !== unsavedOff.seen) {
        log(`[update] the "off" set here was never saved, and another choice (${sw.auto ? 'on' : 'off'}) has been saved since: that one stands.`);
        unsavedOff = null;
      }
    }
    const saved = sw.kind === 'missing' ? autoDefault === true : (sw.kind === 'ok' && sw.auto);
    return { saved, effective: saved && !unsavedOff, readable: sw.rev !== null };
  }

  // Shown, never acted on. What this process learned last, if that is newer
  // than what the state file holds (a file that could not be written).
  function cachedAvailable(st) {
    const fileAt = Number.isFinite(st.lastCheckAt) ? st.lastCheckAt : -Infinity;
    const a = (Number.isFinite(mem.checkAt) && mem.checkAt > fileAt) ? mem.available : st.available;
    const v = a && a.version;
    return (parseVersion(v) && compareVersions(v, currentVersion) > 0) ? { version: v } : null;
  }

  // A version this computer was taken back from: only the person installs it again.
  const heldBack = (st, version) => !!version && (rolledBackSeen === version || (isObj(st.skipAuto) && st.skipAuto.version === version));

  const retryWait = (count) => timings.autoRetryMs * AUTO_RETRY_STEPS[Math.min(posInt(count) ? count : 1, AUTO_RETRY_STEPS.length) - 1];

  // The newest install on record: the shared file's, or this process's own.
  function installRecord(st) {
    const ok = (i) => isObj(i) && parseVersion(i.version) && Number.isFinite(i.at);
    const a = ok(st.installed) ? st.installed : null;
    const b = ok(installedHere) ? installedHere : null;
    if (a && b) return compareVersions(b.version, a.version) > 0 ? b : a;
    return a || b;
  }

  /**
   * A newer build is in place and this process is still the old one: it should
   * end at a quiet moment. { version } or null.
   *
   * An old build that finds itself started AFTER a newer one was installed at
   * its own path was put back on purpose (the person reinstalled the older
   * build, most likely because the newer one did not work). It must not end
   * itself for that record, and it must not fetch that version again by itself:
   * `skipAuto` remembers it. The record itself is left alone: other processes
   * may still be waiting on it. "Update now" and any newer version still work.
   *
   * An install THIS process made is never "taken back", whatever the clock
   * says: a clock that stepped back after it started (a laptop waking, a time
   * sync) would otherwise date its own install before its own start.
   */
  function restartPending() {
    const inst = pendingInstall();
    return inst ? { version: inst.version } : null;
  }
  function pendingInstall() {
    const { st } = loadState();
    const inst = installRecord(st);
    if (!inst) return null;
    if (compareVersions(inst.version, currentVersion) <= 0) return null;
    // Another copy of the Bridge, in another folder, installed that one.
    if (typeof inst.path === 'string' && inst.path && !samePath(inst.path, targetPath, platform)) return null;
    const mine = isObj(installedHere) && inst.version === installedHere.version && inst.at === installedHere.at;
    if (!mine && inst.at > now() + 60_000) return null;   // a clock that went backwards: not a record to act on
    if (!mine && inst.at <= startedAt) {
      if (rolledBackSeen !== inst.version) {
        rolledBackSeen = inst.version;
        log(`[update] this ${currentVersion} was started after ${inst.version} was installed here, so this computer was taken back from ${inst.version}. It will not be installed again by itself; "Update now" still installs it.`);
      }
      if (rolledBackSaved !== inst.version) {
        // The install cleared what was on offer, and the person should be
        // offered it again (owner 2026-12-12): the next look fetches the list.
        if ((isObj(st.skipAuto) && st.skipAuto.version === inst.version)
            || patchState((s) => { s.skipAuto = { version: inst.version, at: now() }; delete s.lastCheckAt; })) rolledBackSaved = inst.version;
      }
      return null;
    }
    if (!fs.existsSync(targetPath)) return null;
    return inst;
  }

  // ── Fetching ───────────────────────────────────────────────────────────────
  async function openUrl(address, { signal, accept }) {
    let url = address;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      // Every hop, not only the first: a redirect must not lead off the list.
      if (!allowedUrl(url, trust)) throw refusal('BAD_ADDRESS', 'The update server sent this Bridge somewhere it does not download from.');
      const res = await fetchImpl(url, {
        redirect: 'manual', signal,
        headers: { 'User-Agent': USER_AGENT, Accept: accept, 'Accept-Encoding': 'identity' },
      });
      if ([301, 302, 303, 307, 308].includes(res.status)) {
        const loc = res.headers.get('location');
        try { if (res.body) await res.body.cancel(); } catch (_) {}
        if (!loc) throw refusal('BAD_REDIRECT', 'The update server sent a redirect with no address.');
        try { url = new URL(loc, url).href; } catch (_) { throw refusal('BAD_REDIRECT', 'The update server sent a redirect this Bridge cannot read.'); }
        continue;
      }
      return res;
    }
    throw refusal('BAD_REDIRECT', 'The update server redirected too many times.');
  }

  async function fetchManifest(url) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timings.manifestTimeoutMs);
    try {
      const res = await openUrl(url, { signal: ac.signal, accept: 'application/json' });
      if (res.status !== 200) { try { if (res.body) await res.body.cancel(); } catch (_) {} throw refusal('LIST_HTTP', `HTTP ${res.status}`); }
      const chunks = [];
      let got = 0;
      if (res.body) {
        for await (const chunk of res.body) {
          got += chunk.length;
          if (got > MAX_MANIFEST_BYTES) throw refusal('MANIFEST_TOO_BIG', 'The update list is too large.');
          chunks.push(Buffer.from(chunk));
        }
      }
      return Buffer.concat(chunks);
    } catch (e) {
      if (ac.signal.aborted) throw refusal('LIST_TIMEOUT', 'The update list took too long.');
      throw e;
    } finally { clearTimeout(timer); }
  }

  /**
   * Is there a newer build? { ok, update: {version,...}|null, reason } or
   * { ok: false, code, message }. Without `force` it answers from the last
   * check when that is recent enough.
   */
  async function check({ force = false } = {}) {
    if (!Array.isArray(trust.keys) || trust.keys.length === 0) return { ok: false, code: 'NO_TRUSTED_KEYS', message: 'This Bridge has no update keys built in.' };
    const loaded = loadState();
    const before = loaded.st;
    // A forced check is the gate before a download. The newest version this
    // computer has seen is in the state file: when the file is there but cannot
    // be read, an empty "seen" would let a replayed older list through. Only
    // the person's own "Update now" may go on past a file that is not a state
    // file at all (it is lost either way, and their act replaces it).
    if (force && (loaded.kind === 'unreadable' || (loaded.kind === 'garbage' && !manualNow))) {
      return { ok: false, code: 'STATE_UNREADABLE', message: 'The update notes on this computer cannot be read.' };
    }
    const t = now();
    if (!force) {
      const fresh = (at, every) => Number.isFinite(at) && t >= at && t - at < every;
      const newest = (a, b) => (Number.isFinite(a) && (!Number.isFinite(b) || a > b)) ? a : b;
      if (fresh(newest(before.lastCheckAt, mem.checkAt), timings.checkEveryMs) || fresh(newest(before.lastTryAt, mem.tryAt), timings.retryEveryMs)) {
        return { ok: true, update: cachedAvailable(before), cached: true };
      }
    }
    const showChecking = phase === 'idle' || phase === 'failed';
    if (showChecking) setPhase('checking');
    // Back to idle only if nothing else (an install the person asked for)
    // moved the phase on meanwhile.
    const done = () => { if (showChecking && phase === 'checking') setPhase('idle'); };
    let lastFailure = { ok: false, code: 'CHECK_FAILED', message: 'The update list could not be read.' };
    let verdict = null;
    for (const url of trust.manifestUrls) {
      try {
        const bytes = await fetchManifest(url);
        const r = readManifest(bytes, { trust, currentVersion, platformKey, highestSeen: newestOf(before.highestSeen, mem.highestSeen) });
        if (r.ok) { verdict = r; break; }
        lastFailure = r;
        log(`[update] list refused (${r.code}): ${r.message}`);
      } catch (e) {
        lastFailure = { ok: false, code: failureCode(e, 'NETWORK'), message: failureText(e) };
        log(`[update] list not read (${lastFailure.code}): ${lastFailure.message}`);
      }
    }
    // What this process learned is kept in memory only while the state file
    // cannot take it; otherwise the file decides (another process may clear
    // lastCheckAt on purpose, so that the list is fetched again).
    if (!verdict) {
      mem.tryAt = patchState((s) => { s.lastTryAt = t; }) ? NaN : t;
      done();
      return lastFailure;
    }
    // The version this list carries, whatever it offers: also one this Bridge
    // cannot take by itself (the installer must, or there is no build for this
    // computer), or one at or below the running version.
    const seen = verdict.update ? verdict.update.version : verdict.version;
    // The newest version seen is read again at the moment of writing: another
    // Bridge process may have been shown a newer one while this one fetched.
    // Every list is held to it, not only one that offers a build: an older list
    // must not clear what is on offer, nor count as a fresh check.
    let looked = false;
    let stepBack = '';
    const wrote = patchState((s) => {
      looked = true;
      const newest = newestOf(s.highestSeen, mem.highestSeen);
      if (parseVersion(seen) && newest && compareVersions(seen, newest) < 0) {
        stepBack = newest;
        return false;
      }
      s.lastCheckAt = t;
      delete s.lastTryAt;
      if (parseVersion(seen) && (!parseVersion(s.highestSeen) || compareVersions(seen, s.highestSeen) > 0)) s.highestSeen = seen;
      if (verdict.update) s.available = { version: verdict.update.version, published: verdict.update.published };
      else delete s.available;
      return true;
    }, { person: manualNow });
    if (parseVersion(seen)) mem.highestSeen = newestOf(mem.highestSeen, seen);
    if (stepBack) {
      log(`[update] list refused (ROLLBACK): it is for ${seen}, and this computer has since been shown ${stepBack}.`);
      done();
      return { ok: false, code: 'ROLLBACK', message: 'The update list is older than one this computer has already seen.' };
    }
    if (force && !looked) {
      done();
      return { ok: false, code: 'STATE_UNREADABLE', message: 'The update notes on this computer cannot be read.' };
    }
    mem.checkAt = wrote ? NaN : t;
    mem.tryAt = NaN;
    mem.available = (!wrote && verdict.update) ? { version: verdict.update.version, published: verdict.update.published } : null;
    done();
    return verdict;
  }

  // ── The lock: one download at a time on this computer ─────────────────────
  function takeLock() {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        fs.mkdirSync(stateDir, { recursive: true });
        fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: now() }), { flag: 'wx' });
        return true;
      } catch (e) {
        if (!e || e.code !== 'EEXIST') return false;
        let info = null;
        try { info = JSON.parse(fs.readFileSync(lockPath, 'utf8')); } catch (_) {}
        const stale = !isObj(info) || !Number.isFinite(info.at) || now() - info.at > timings.lockStaleMs || !pidAlive(info.pid);
        if (!stale) return false;
        try { fs.unlinkSync(lockPath); } catch (_) { return false; }
      }
    }
    return false;
  }
  function releaseLock() {
    try {
      const info = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      if (isObj(info) && info.pid === process.pid) fs.unlinkSync(lockPath);
    } catch (_) {}
  }

  /**
   * A swap that was cut off between its two renames (the computer lost power,
   * the process was ended) leaves NO program at the path and the working one
   * under its ".old-" name: nothing can start the Bridge until it is put back.
   * Only when nobody is in the middle of a swap (the lock). True when a
   * program was put back.
   *
   * An installer does not take the lock, and its own swap leaves the path
   * empty for a moment (seconds, while a scanner holds the new file). Putting
   * the old program back then would undo the install. So, unless the caller
   * holds the lock (it is in the middle of its own swap), the path must have
   * been empty at two looks at least `recoverAfterMs` apart.
   */
  function recover(haveLock = false) {
    if (fs.existsSync(targetPath)) { missingSince = null; return false; }
    if (!haveLock) {
      const t = now();
      if (missingSince === null || t < missingSince) { missingSince = t; return false; }
      if (t - missingSince < timings.recoverAfterMs) return false;
      if (!takeLock()) return false;
    }
    try {
      if (fs.existsSync(targetPath)) return false;
      const back = putProgramBack(targetPath) === true;
      if (back) log('[update] the Bridge program was missing from its place (an update was cut off half way). The last working copy is back.');
      return back;
    } catch (_) { return false; } finally {
      if (!haveLock) releaseLock();
      if (fs.existsSync(targetPath)) missingSince = null;
    }
  }

  // ── Download ───────────────────────────────────────────────────────────────
  async function download(up, staged) {
    const ac = new AbortController();
    const total = setTimeout(() => ac.abort(), timings.downloadTotalMs);
    let idle = null;
    const kick = () => { clearTimeout(idle); idle = setTimeout(() => ac.abort(), timings.downloadIdleMs); };
    let fh = null;
    let lastShown = 0;
    let done = false;
    let switchedOff = false;
    stopAuto = () => { if (manualNow) return; switchedOff = true; ac.abort(); };
    try {
      switchStillOn();   // switched off since this try began: do not even start
      kick();
      const res = await openUrl(up.url, { signal: ac.signal, accept: 'application/octet-stream' });
      if (res.status !== 200 || !res.body) throw refusal('DOWNLOAD_HTTP', `HTTP ${res.status}`);
      const len = res.headers.get('content-length');
      if (len !== null && !res.headers.get('content-encoding') && Number(len) !== up.size) {
        throw refusal('SIZE_MISMATCH', 'The download is not the size the release list promised.');
      }
      // 'wx': a new file of its own, never one that exists.
      fh = await fs.promises.open(staged, 'wx', 0o755);
      let got = 0;
      for await (const chunk of res.body) {
        kick();
        got += chunk.length;
        if (got > up.size) throw refusal('SIZE_MISMATCH', 'The download is larger than the release list promised.');
        await fh.write(chunk);
        const t = now();
        if (t - lastShown >= 500) { lastShown = t; setPhase('downloading', { version: up.version, progress: got / up.size }); }
      }
      if (got !== up.size) throw refusal('SIZE_MISMATCH', 'The download is smaller than the release list promised.');
      await fh.sync();
      done = true;
    } catch (e) {
      if (switchedOff) throw refusal('SWITCHED_OFF', 'Automatic updates were switched off while this one was downloading.');
      if (e instanceof Refusal) throw e;
      if (ac.signal.aborted) throw refusal('DOWNLOAD_TIMEOUT', 'The download took too long.');
      throw e;
    } finally {
      stopAuto = null;
      clearTimeout(total); clearTimeout(idle);
      // Whatever stopped it, the connection is not left open behind it.
      if (!done) { try { ac.abort(); } catch (_) {} }
      if (fh) { try { await fh.close(); } catch (_) {} }
    }
  }

  // An automatic try obeys the switch until the last moment; a switch file
  // that cannot be read counts as "off". A try the person asked for is not
  // stopped by it.
  function switchStillOn() {
    if (manualNow) return;
    if (!switchNow().effective) throw refusal('SWITCHED_OFF', 'Automatic updates were switched off before this one was installed.');
  }

  /**
   * Take the update now. { ok: true, installed: true, version } when the new
   * build is in place; { ok: true, installed: false, reason } when there was
   * nothing to take; { ok: false, code, message } when it was refused, with
   * the old program untouched.
   *
   * `manual` (the default) = the person asked for it. tick() passes false.
   */
  async function apply({ manual = true } = {}) {
    if (busy) {
      // The person asked while an automatic try is running: that try is now theirs.
      if (manual === true) manualNow = true;
      return { ok: false, code: 'BUSY', message: 'An update is already being installed.' };
    }
    busy = true;
    manualNow = manual === true;
    let staged = null;
    let locked = false;
    let version = '';
    try {
      locked = takeLock();
      if (!locked) return { ok: false, code: 'BUSY', message: 'An update is already being installed.' };
      recover(true);

      const c = await check({ force: true });
      if (!c.ok) {
        // No build was tried, so this is not a failure of one: it must not
        // replace the record that holds an automatic retry back. An automatic
        // try treats it as any failed check (quiet); the person is told.
        log(`[update] not installed (${c.code}): the release list could not be used. The Bridge on this computer is unchanged.`);
        if (manualNow) setPhase('failed', { code: c.code, version: '', shown: true });
        return { ok: false, code: c.code, message: c.message };
      }
      if (!c.update) return { ok: true, installed: false, reason: c.reason || 'UP_TO_DATE' };
      const up = c.update;
      version = up.version;

      const pending = restartPending();
      if (pending && compareVersions(pending.version, up.version) >= 0) return { ok: true, installed: true, version: pending.version, already: true };

      setPhase('downloading', { version, progress: 0 });
      staged = `${targetPath}.new-${process.pid}${now()}`;
      await download(up, staged);
      switchStillOn();

      setPhase('verifying', { version });
      const st = fs.statSync(staged);
      if (st.size !== up.size) throw refusal('SIZE_MISMATCH', 'The downloaded file is not the size the release list promised.');
      const sha = await hashFile(staged);
      if (sha !== up.sha256) throw refusal('HASH_MISMATCH', 'The downloaded file is not the one the release list describes.');

      if (platform === 'win32' && Array.isArray(trust.windowsSigners) && trust.windowsSigners.length > 0) {
        const sig = await checkSignature(staged, trust.windowsSigners);
        if (!sig || !sig.ok) throw refusal((sig && sig.code) || 'CODE_SIGNATURE_BAD', (sig && sig.message) || 'The download is not signed by Pinako.');
      }
      if (platform !== 'win32') fs.chmodSync(staged, 0o755);

      await selfTest(staged, up.version, timings.selfTestMs, trustLineOf(trust));
      await startTest(staged, timings.startTestMs);

      switchStillOn();            // the last moment the switch can stop an automatic try
      swap(targetPath, staged);   // throws with the old program back in place
      staged = null;
      installedHere = { version: up.version, at: now(), from: currentVersion, path: targetPath, manual: manualNow };
      const saved = patchState((s) => {
        s.installed = { ...installedHere };
        delete s.available;
        delete s.lastError;
        delete s.skipAuto;
      }, { person: manualNow });
      if (!saved) log(`[update] ${names.state} could not be written. This process knows about the install; other Bridge processes will not until they restart.`);
      memFail = { version: '', count: 0, at: NaN };
      rolledBackSeen = '';
      log(`[update] ${up.version} is in place (was ${currentVersion}). It takes over when this process ends.`);
      setPhase('idle');
      return { ok: true, installed: true, version: up.version };
    } catch (e) {
      if (staged) { try { fs.unlinkSync(staged); } catch (_) {} }
      const code = failureCode(e, 'UPDATE_FAILED');
      const message = failureText(e);
      if (code === 'SWITCHED_OFF' && !manualNow) {
        log(`[update] ${version} was not installed: automatic updates were switched off first. The Bridge on this computer is unchanged.`);
        setPhase('idle');
        return { ok: true, installed: false, reason: 'SWITCHED_OFF' };
      }
      // A swap that could not put the old program back must not leave the path empty.
      recover(true);
      const wasManual = manualNow;
      memFail = { version, count: memFail.version === version ? memFail.count + 1 : 1, at: now() };
      let count = memFail.count;
      let everManual = wasManual;
      patchState((s) => {
        const prev = (isObj(s.lastError) && s.lastError.version === version) ? s.lastError : null;
        if (prev) {
          count = Math.max(count, (posInt(prev.count) ? prev.count : 1) + 1);
          if (prev.manual === true) everManual = true;
        }
        s.lastError = { code, at: now(), version, count, manual: everManual };
      }, { person: wasManual });
      memFail.count = count;
      log(`[update] not installed (${code}): ${message.replace(/[.\s]+$/, '')}. The Bridge on this computer is unchanged.`);
      setPhase('failed', { code, version, shown: everManual || count >= FAIL_NOTICE_AFTER });
      return { ok: false, code, message };
    } finally {
      if (locked) releaseLock();
      busy = false;
      manualNow = false;
    }
  }

  /** The periodic step: check, and install when the person chose "automatically". */
  async function tick() {
    recover();
    const loaded = loadState();
    if (!loaded.known) {
      // Nothing installs by itself. A file that is there but is not a state file
      // never heals, and only the person's own press replaces it (check and
      // patchState let it through): so look whether a newer build exists, and
      // status() reports the file as a failure, which offers that press.
      if (loaded.kind === 'garbage') await check();
      return { ok: false, code: 'STATE_UNREADABLE', message: 'The update notes on this computer cannot be read.' };
    }
    const c = await check();
    if (!c.ok || !c.update) return c;
    if (restartPending()) return c;
    if (!switchNow().effective) return c;
    const st = loadState().st;      // after restartPending: it may have written skipAuto
    if (heldBack(st, c.update.version)) return c;
    // It failed before: wait, longer each time. The written record, or this
    // process's own when that is newer (a state file that cannot be written).
    // A time in the future (the clock was changed) holds nothing back.
    let le = (isObj(st.lastError) && st.lastError.version === c.update.version && Number.isFinite(st.lastError.at)) ? st.lastError : null;
    if (memFail.version === c.update.version && Number.isFinite(memFail.at) && (!le || memFail.at > le.at)) le = memFail;
    const t = now();
    if (le && le.at <= t && t - le.at < retryWait(le.count)) return c;
    return apply({ manual: false });
  }

  /**
   * The person's switch, written to its own file at once. Pinako is shown what
   * is saved, so a choice that did not stick is seen not to. If it cannot be
   * written: an "off" still holds in this process at once and is written on a
   * later retrySwitch(); an "on" is not kept at all (nothing turns on unless it
   * is saved, and the person sees the box go back and can set it again).
   */
  function setAuto(on) {
    const before = readSwitch();
    unsavedOff = null;            // the person's newest choice replaces any older unsaved one
    const at = now();
    if (writeFileWhole(switchPath, JSON.stringify({ auto: on === true, at }))) {
      switchTrouble = '';
    } else if (on === true) {
      log(`[update] the switch (on) could not be saved to ${names.switch}. It is not kept: nothing turns on unless it is saved. Pinako is shown what is saved.`);
    } else {
      unsavedOff = { at, seen: before.rev };
      log(`[update] the switch (off) could not be saved to ${names.switch}. This process keeps to it and tries again every few seconds; Pinako is shown what is saved.`);
    }
    if (!switchNow().effective && busy && !manualNow && stopAuto) { try { stopAuto(); } catch (_) {} }
    try { onChange(); } catch (_) {}
  }

  /**
   * Called on the host's short poll: write an "off" that could not be written
   * yet, unless someone saved a choice since (then theirs stands). Not while
   * the file cannot be read: nothing installs by itself meanwhile anyway. True
   * when nothing is left unsaved.
   */
  function retrySwitch() {
    if (!unsavedOff) return true;
    const sw = switchNow();       // drops it when another choice has been saved since
    if (!unsavedOff) { try { onChange(); } catch (_) {} return true; }
    if (!sw.readable) return false;
    if (!writeFileWhole(switchPath, JSON.stringify({ auto: false, at: unsavedOff.at }))) return false;
    unsavedOff = null;
    switchTrouble = '';
    log('[update] the switch (off) is saved now.');
    try { onChange(); } catch (_) {}
    return true;
  }

  /**
   * What Pinako is told. state:
   *   none         nothing newer is known
   *   available    a newer build exists; nothing has been downloaded
   *   downloading  (progress 0..1) / verifying
   *   installed    the new build is in place and takes over at the next quiet moment
   *   failed       (code) the version on offer could not be installed; the old
   *                Bridge is unchanged. Said at once when the person asked for
   *                the install, and from the second failure in a row when it
   *                was automatic. It stays until that version installs or a
   *                newer one is on offer.
   * auto: the switch as it is saved for this computer.
   * manual: true when the person's own press decides this update, whatever the
   *   switch says: a version this computer was taken back from (it is not
   *   installed by itself again), or a try the person asked for, on its way in
   *   or in place. Pinako shows it as it would with the switch off. Absent
   *   otherwise.
   */
  function status() {
    const loaded = loadState();
    const st = loaded.st;
    const out = { can: true, auto: switchNow().saved, state: 'none', version: '' };
    if (phase === 'downloading' || phase === 'verifying') {
      out.state = phase; out.version = phaseVersion;
      if (phase === 'downloading') out.progress = Math.max(0, Math.min(1, progress));
      if (manualNow) out.manual = true;
      return out;
    }
    const pending = pendingInstall();
    if (pending) {
      out.state = 'installed'; out.version = pending.version;
      if (pending.manual === true) out.manual = true;
      return out;
    }
    const avail = cachedAvailable(st);
    // This process's own failure, unless a different (newer) version is on
    // offer by now: that one is the news.
    if (phase === 'failed' && failShown && !(phaseVersion && avail && avail.version !== phaseVersion)) {
      out.state = 'failed'; out.code = failCode; out.version = phaseVersion || (avail ? avail.version : '');
      return out;
    }
    // A notes file that is there but is not a state file stops every automatic
    // install for good. Said at once, while a newer build is on offer: the
    // person's "Try again" replaces the file.
    if (loaded.kind === 'garbage' && avail) {
      out.state = 'failed'; out.code = 'STATE_UNREADABLE'; out.version = avail.version;
      return out;
    }
    const le = st.lastError;
    if (avail && isObj(le) && le.version === avail.version && typeof le.code === 'string' && le.code
        && (le.manual === true || (posInt(le.count) && le.count >= FAIL_NOTICE_AFTER))) {
      out.state = 'failed'; out.code = cleanCode(le.code); out.version = avail.version;
      return out;
    }
    if (avail) {
      out.state = 'available'; out.version = avail.version;
      if (heldBack(st, avail.version)) out.manual = true;
    }
    return out;
  }

  /**
   * Old copies an earlier swap renamed aside, and downloads that never got in.
   * One try each: a copy still running stays for next time. Nothing at all
   * while the program itself is missing: an old copy is then the only program
   * there is (recover() puts it back).
   */
  function cleanOldCopies() {
    if (!fs.existsSync(targetPath)) return;
    const dir = path.dirname(targetPath);
    const base = path.basename(targetPath);
    let names2 = [];
    try { names2 = fs.readdirSync(dir); } catch (_) { return; }
    for (const n of names2) {
      const old = n.startsWith(`${base}.old-`) && /^\d+$/.test(n.slice(base.length + 5));
      const fresh = n.startsWith(`${base}.new-`) && /^\d+$/.test(n.slice(base.length + 5));
      if (!old && !fresh) continue;
      const p = path.join(dir, n);
      try {
        if (fresh && now() - fs.statSync(p).mtimeMs < 3600_000) continue;   // someone may still be writing it
        fs.unlinkSync(p);
      } catch (_) {}
    }
  }

  // A download or a check before a swap is under way: the host must not end
  // this process for a new build now.
  const isBusy = () => busy;

  return { check, apply, tick, status, setAuto, retrySwitch, restartPending, cleanOldCopies, recover, isBusy };
}
