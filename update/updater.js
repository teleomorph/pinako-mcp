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
 *   5. Run the new file once with --diag: it must start and say it is the
 *      version the list promised.
 *   6. Only then: rename the running program aside and the new one into place
 *      (setup/replace-binary.js). The running process keeps running from the
 *      renamed file; whatever starts next gets the new one.
 * Any failure deletes the download, leaves the old program exactly where it
 * was, and is reported. Nothing is ever run that did not pass 1 to 4.
 *
 * It never restarts anything. host.js decides when this process may end so the
 * new build takes over (a quiet moment; see "Self-update" there).
 *
 * Several Bridge processes can be alive at once (one per browser). They share
 * one small state file and one lock in the Pinako folder, so the list is
 * fetched once per period and one process downloads at a time.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { readManifest, allowedUrl, compareVersions, parseVersion, MAX_MANIFEST_BYTES } from './manifest.js';
import { checkWindowsSignature } from './authenticode.js';
import { swapIn } from '../setup/replace-binary.js';

export const DEFAULT_TIMINGS = Object.freeze({
  checkEveryMs: 12 * 3600_000,    // the list is fetched at most this often, per computer
  retryEveryMs: 30 * 60_000,      // after a fetch that failed
  autoRetryMs: 6 * 3600_000,      // an automatic install that failed is not retried sooner
  manifestTimeoutMs: 20_000,
  downloadIdleMs: 60_000,         // no bytes for this long: give up
  downloadTotalMs: 30 * 60_000,
  selfTestMs: 90_000,             // a virus scanner can hold a fresh program for a while
  lockStaleMs: 45 * 60_000,
});

const MAX_REDIRECTS = 5;
const STATE_FILE = 'bridge-update.json';
const LOCK_FILE = 'bridge-update.lock';
const USER_AGENT = 'pinako-ai-bridge-updater';

class Refusal extends Error {
  constructor(code, message) { super(message || code); this.code = code; }
}
const refusal = (code, message) => new Refusal(code, message);

const isObj = (o) => !!o && typeof o === 'object' && !Array.isArray(o);

// ── The shared state file ────────────────────────────────────────────────────
// { lastCheckAt, lastTryAt, highestSeen, available: { version, published },
//   auto, installed: { version, at, from }, lastError: { code, at, version } }
// It lives in the person's own folder and is trusted no further than "what this
// computer last saw": it never decides what is downloaded or run.
function readStateFile(dir) {
  try {
    const o = JSON.parse(fs.readFileSync(path.join(dir, STATE_FILE), 'utf8'));
    return isObj(o) ? o : {};
  } catch (_) { return {}; }
}

function writeStateFile(dir, state) {
  const file = path.join(dir, STATE_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(state), 'utf8');
    fs.renameSync(tmp, file);
    return true;
  } catch (_) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    return false;
  }
}

const pidAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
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

/** Run the new program once: it must start and name the promised version. */
export function runSelfTest(file, version, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(file, ['--diag'], { timeout: timeoutMs, windowsHide: true, encoding: 'utf8', maxBuffer: 64 * 1024 }, (err, stdout) => {
      if (err) return reject(refusal('SELF_TEST_FAILED', `The new build did not start (${err.code || err.message}).`));
      const lines = String(stdout).split(/\r?\n/).map((l) => l.trim());
      if (!lines.includes(`version: ${version}`)) return reject(refusal('SELF_TEST_FAILED', 'The new build is not the version the release list promised.'));
      resolve();
    });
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
 *   Test seams: fetchImpl, selfTest, checkSignature, swap, now, timings, platform
 */
export function createUpdater(opts) {
  const {
    trust, currentVersion, targetPath, stateDir, platformKey,
    log = () => {},
    autoDefault = false,
    onChange = () => {},
    fetchImpl = (...a) => fetch(...a),
    selfTest = runSelfTest,
    checkSignature = checkWindowsSignature,
    swap = swapIn,
    now = Date.now,
    platform = process.platform,
  } = opts;
  const timings = { ...DEFAULT_TIMINGS, ...(opts.timings || {}) };
  const startedAt = now();

  // What THIS process is doing. Everything else is read from the state file.
  let phase = 'idle';            // idle | checking | downloading | verifying | failed
  let phaseVersion = '';
  let progress = 0;
  let failCode = '';
  let busy = false;

  function setPhase(next, extra = {}) {
    phase = next;
    if (extra.version !== undefined) phaseVersion = extra.version;
    progress = extra.progress !== undefined ? extra.progress : 0;
    failCode = extra.code || '';
    try { onChange(); } catch (_) {}
  }

  const readState = () => readStateFile(stateDir);
  function patchState(fn) {
    const st = readState();
    fn(st);
    writeStateFile(stateDir, st);
    return st;
  }

  const isAuto = (st) => (typeof st.auto === 'boolean' ? st.auto : autoDefault);

  // Shown, never acted on.
  function cachedAvailable(st) {
    const v = st.available && st.available.version;
    return (parseVersion(v) && compareVersions(v, currentVersion) > 0) ? { version: v } : null;
  }

  /**
   * A newer build is in place and this process is still the old one.
   * A record that says so about a process that started AFTER the install is
   * wrong (the install was undone, or an older installer ran since): it is
   * dropped, or this Bridge would restart for it forever.
   */
  function restartPending() {
    const st = readState();
    const inst = st.installed;
    if (!isObj(inst) || !parseVersion(inst.version)) return null;
    if (compareVersions(inst.version, currentVersion) <= 0) return null;
    if (!Number.isFinite(inst.at) || inst.at <= startedAt) {
      patchState((s) => { delete s.installed; });
      log(`[update] dropped a stale record of ${inst.version}: this ${currentVersion} started after it.`);
      return null;
    }
    if (!fs.existsSync(targetPath)) return null;
    return { version: inst.version };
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
    const before = readState();
    const t = now();
    if (!force) {
      const fresh = (at, every) => Number.isFinite(at) && t >= at && t - at < every;
      if (fresh(before.lastCheckAt, timings.checkEveryMs) || fresh(before.lastTryAt, timings.retryEveryMs)) {
        return { ok: true, update: cachedAvailable(before), cached: true };
      }
    }
    const showChecking = phase === 'idle' || phase === 'failed';
    if (showChecking) setPhase('checking');
    let lastFailure = { ok: false, code: 'CHECK_FAILED', message: 'The update list could not be read.' };
    let verdict = null;
    for (const url of trust.manifestUrls) {
      try {
        const bytes = await fetchManifest(url);
        const r = readManifest(bytes, { trust, currentVersion, platformKey, highestSeen: before.highestSeen });
        if (r.ok) { verdict = r; break; }
        lastFailure = r;
        log(`[update] list refused (${r.code}): ${r.message}`);
      } catch (e) {
        lastFailure = { ok: false, code: e.code || 'NETWORK', message: e.message || String(e) };
        log(`[update] list not read (${lastFailure.code}): ${lastFailure.message}`);
      }
    }
    if (!verdict) {
      patchState((s) => { s.lastTryAt = t; });
      if (showChecking) setPhase('idle');
      return lastFailure;
    }
    patchState((s) => {
      s.lastCheckAt = t;
      delete s.lastTryAt;
      if (verdict.update) {
        s.available = { version: verdict.update.version, published: verdict.update.published };
        if (!parseVersion(s.highestSeen) || compareVersions(verdict.update.version, s.highestSeen) > 0) s.highestSeen = verdict.update.version;
      } else {
        delete s.available;
      }
    });
    if (showChecking) setPhase('idle');
    return verdict;
  }

  // ── The lock: one download at a time on this computer ─────────────────────
  const lockPath = path.join(stateDir, LOCK_FILE);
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

  // ── Download ───────────────────────────────────────────────────────────────
  async function download(up, staged) {
    const ac = new AbortController();
    const total = setTimeout(() => ac.abort(), timings.downloadTotalMs);
    let idle = null;
    const kick = () => { clearTimeout(idle); idle = setTimeout(() => ac.abort(), timings.downloadIdleMs); };
    let fh = null;
    let lastShown = 0;
    try {
      kick();
      const res = await openUrl(up.url, { signal: ac.signal, accept: 'application/octet-stream' });
      if (res.status !== 200 || !res.body) { try { if (res.body) await res.body.cancel(); } catch (_) {} throw refusal('DOWNLOAD_HTTP', `HTTP ${res.status}`); }
      const len = res.headers.get('content-length');
      if (len !== null && !res.headers.get('content-encoding') && Number(len) !== up.size) {
        try { await res.body.cancel(); } catch (_) {}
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
    } catch (e) {
      if (ac.signal.aborted) throw refusal('DOWNLOAD_TIMEOUT', 'The download took too long.');
      throw e;
    } finally {
      clearTimeout(total); clearTimeout(idle);
      if (fh) { try { await fh.close(); } catch (_) {} }
    }
  }

  /**
   * Take the update now. { ok: true, installed: true, version } when the new
   * build is in place; { ok: true, installed: false, reason } when there was
   * nothing to take; { ok: false, code, message } when it was refused, with
   * the old program untouched.
   */
  async function apply() {
    if (busy) return { ok: false, code: 'BUSY', message: 'An update is already being installed.' };
    busy = true;
    let staged = null;
    let locked = false;
    let version = '';
    try {
      locked = takeLock();
      if (!locked) return { ok: false, code: 'BUSY', message: 'An update is already being installed.' };

      const c = await check({ force: true });
      if (!c.ok) throw refusal(c.code, c.message);
      if (!c.update) return { ok: true, installed: false, reason: c.reason || 'UP_TO_DATE' };
      const up = c.update;
      version = up.version;

      const pending = restartPending();
      if (pending && compareVersions(pending.version, up.version) >= 0) return { ok: true, installed: true, version: pending.version, already: true };

      setPhase('downloading', { version, progress: 0 });
      staged = `${targetPath}.new-${process.pid}${now()}`;
      await download(up, staged);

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

      await selfTest(staged, up.version, timings.selfTestMs);

      swap(targetPath, staged);   // throws with the old program back in place
      staged = null;
      patchState((s) => {
        s.installed = { version: up.version, at: now(), from: currentVersion };
        delete s.available;
        delete s.lastError;
      });
      log(`[update] ${up.version} is in place (was ${currentVersion}). It takes over when this process ends.`);
      setPhase('idle');
      return { ok: true, installed: true, version: up.version };
    } catch (e) {
      const code = (e && e.code && typeof e.code === 'string') ? e.code : 'UPDATE_FAILED';
      const message = (e && e.message) || String(e);
      if (staged) { try { fs.unlinkSync(staged); } catch (_) {} }
      patchState((s) => { s.lastError = { code, at: now(), version }; });
      log(`[update] not installed (${code}): ${message}. The Bridge on this computer is unchanged.`);
      setPhase('failed', { code, version });
      return { ok: false, code, message };
    } finally {
      if (locked) releaseLock();
      busy = false;
    }
  }

  /** The periodic step: check, and install when the person chose "automatically". */
  async function tick() {
    const c = await check();
    if (!c.ok || !c.update) return c;
    const st = readState();
    if (!isAuto(st)) return c;
    if (restartPending()) return c;
    const le = st.lastError;
    if (isObj(le) && le.version === c.update.version && Number.isFinite(le.at) && now() - le.at < timings.autoRetryMs) return c;
    return apply();
  }

  function setAuto(on) {
    patchState((s) => { s.auto = on === true; });
    try { onChange(); } catch (_) {}
  }

  /**
   * What Pinako is told. state:
   *   none         nothing newer is known
   *   available    a newer build exists; nothing has been downloaded
   *   downloading  (progress 0..1) / verifying
   *   installed    the new build is in place and takes over at the next quiet moment
   *   failed       (code) the last try was refused; the old Bridge is unchanged
   */
  function status() {
    const st = readState();
    const out = { can: true, auto: isAuto(st), state: 'none', version: '' };
    if (phase === 'downloading' || phase === 'verifying') {
      out.state = phase; out.version = phaseVersion;
      if (phase === 'downloading') out.progress = Math.max(0, Math.min(1, progress));
      return out;
    }
    const pending = restartPending();
    if (pending) { out.state = 'installed'; out.version = pending.version; return out; }
    const avail = cachedAvailable(st);
    if (phase === 'failed') {
      out.state = 'failed'; out.code = failCode; out.version = phaseVersion || (avail ? avail.version : '');
      return out;
    }
    if (avail) { out.state = 'available'; out.version = avail.version; }
    return out;
  }

  /**
   * Old copies an earlier swap renamed aside, and downloads that never got in.
   * One try each: a copy still running stays for next time.
   */
  function cleanOldCopies() {
    const dir = path.dirname(targetPath);
    const base = path.basename(targetPath);
    let names = [];
    try { names = fs.readdirSync(dir); } catch (_) { return; }
    for (const n of names) {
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

  return { check, apply, tick, status, setAuto, restartPending, cleanOldCopies };
}
