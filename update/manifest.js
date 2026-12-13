/**
 * update/manifest.js
 *
 * Reads a release list ("manifest") the Bridge downloaded and says whether it
 * may be believed, and what it offers this computer. Nothing here touches the
 * network or the disk: bytes in, a verdict out.
 *
 * THE RULE: nothing in a manifest is read until its signature has been checked
 * against a key built into this Bridge (update/trust.js). The file comes from a
 * web address, and a web address can be taken over; the key cannot be swapped
 * from outside. HTTPS alone is never the reason a download is trusted.
 *
 * The file on the server:
 *   { "signed": "<base64 of the list's exact bytes>",
 *     "signatures": [ { "keyId": "p1", "sig": "<base64, 64 bytes>" } ] }
 * The signature covers SIGN_CONTEXT + those exact bytes, so nothing has to be
 * re-serialized to check it, and a signature made for anything else can never
 * pass for an update list.
 *
 * The list itself (after the check):
 *   { "schema": 1, "product": "pinako-ai-bridge", "line": 1,
 *     "version": "1.3.7", "published": "2026-12-12T00:00:00Z",
 *     "minFrom": "1.3.7",                       (optional)
 *     "assets": { "win32-x64": { "url": "...", "size": 93000000, "sha256": "<hex>" } } }
 *
 * What a signed list still cannot make this Bridge do:
 *   - take another product's or another release line's build (product, line,
 *     and the first number of the version must all match this Bridge);
 *   - go back to an older build (never at or below the running version, never
 *     below the newest version this computer has already been offered);
 *   - download from an address outside the built-in list of hosts.
 */

import { createPublicKey, verify as cryptoVerify } from 'node:crypto';

export const SIGN_CONTEXT = 'pinako-bridge-update-v1\n';
export const MANIFEST_SCHEMA = 1;
export const MAX_MANIFEST_BYTES = 64 * 1024;
export const MAX_ASSET_BYTES = 600 * 1024 * 1024;
const MAX_SIGNATURES = 8;

const fail = (code, message) => ({ ok: false, code, message });

// "1.3.10" is [1, 3, 10]. Exactly three plain numbers: a tag, a "v" or a
// pre-release suffix is not a version an update may carry.
export function parseVersion(v) {
  const m = /^(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/.exec(typeof v === 'string' ? v : '');
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

// Below 0 when a is older than b, 0 when equal, above 0 when newer; null when
// either is not a version (the caller must refuse, never guess).
export function compareVersions(a, b) {
  const x = parseVersion(a), y = parseVersion(b);
  if (!x || !y) return null;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

const isPlainObject = (o) => !!o && typeof o === 'object' && !Array.isArray(o);

// Strict base64: what decodes must encode back to the same text.
function fromBase64(text) {
  if (typeof text !== 'string' || !text || !/^[A-Za-z0-9+/]+={0,2}$/.test(text)) return null;
  const buf = Buffer.from(text, 'base64');
  return buf.toString('base64') === text ? buf : null;
}

function publicKeyOf(entry) {
  // 32 raw bytes, base64url, as a JWK: the one import form every Node this
  // Bridge is built on accepts.
  return createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: entry.x }, format: 'jwk' });
}

/**
 * Check the signature. Returns { ok: true, payload: Buffer, keyId } or a
 * refusal. `keys` is the built-in list: [{ id, x }].
 */
export function verifyEnvelope(bytes, keys) {
  if (!Buffer.isBuffer(bytes)) return fail('MANIFEST_SHAPE', 'The update list is not bytes.');
  if (bytes.length > MAX_MANIFEST_BYTES) return fail('MANIFEST_TOO_BIG', 'The update list is too large.');
  if (!Array.isArray(keys) || keys.length === 0) return fail('NO_TRUSTED_KEYS', 'This Bridge has no update keys built in.');

  let env;
  try { env = JSON.parse(bytes.toString('utf8')); } catch (_) { return fail('MANIFEST_NOT_JSON', 'The update list is not valid JSON.'); }
  if (!isPlainObject(env) || !Array.isArray(env.signatures) || env.signatures.length > MAX_SIGNATURES) {
    return fail('MANIFEST_SHAPE', 'The update list has the wrong shape.');
  }
  const payload = fromBase64(env.signed);
  if (!payload) return fail('MANIFEST_SHAPE', 'The update list has the wrong shape.');

  const message = Buffer.concat([Buffer.from(SIGN_CONTEXT, 'utf8'), payload]);
  let sawOurKey = false;
  for (const key of keys) {
    let pub;
    try { pub = publicKeyOf(key); } catch (_) { continue; }
    for (const s of env.signatures) {
      if (!isPlainObject(s) || s.keyId !== key.id) continue;
      sawOurKey = true;
      const sig = fromBase64(s.sig);
      if (!sig || sig.length !== 64) continue;
      let good = false;
      try { good = cryptoVerify(null, message, pub, sig); } catch (_) { good = false; }
      if (good) return { ok: true, payload, keyId: key.id };
    }
  }
  return sawOurKey
    ? fail('SIGNATURE_BAD', 'The update list is not signed by Pinako.')
    : fail('SIGNATURE_MISSING', 'The update list carries no signature this Bridge knows.');
}

/** Is this address one the Bridge may fetch from? `trust` is update/trust.js. */
export function allowedUrl(address, trust) {
  let u;
  try { u = new URL(address); } catch (_) { return false; }
  if (u.username || u.password) return false;
  const host = u.hostname.toLowerCase();
  // A test build may fetch from this computer itself, over plain http.
  if (trust.test === true && (host === '127.0.0.1' || host === 'localhost')) {
    return u.protocol === 'http:' || u.protocol === 'https:';
  }
  if (u.protocol !== 'https:' || u.port !== '') return false;
  if ((trust.hosts || []).includes(host)) return true;
  return (trust.hostSuffixes || []).some((s) => typeof s === 'string' && s.startsWith('.') && host.endsWith(s));
}

/**
 * Read a list whose signature already passed. Returns
 *   { ok: true, update: { version, url, size, sha256, published } }  an update for this computer
 *   { ok: true, update: null, reason }                               nothing to take
 *   { ok: true, update: null, reason, version }                      a newer build this Bridge cannot take by itself
 *   { ok: false, code, message }                                     refused
 *
 * ctx: { trust, currentVersion, platformKey, highestSeen }
 */
export function readRelease(payload, ctx) {
  const { trust, currentVersion, platformKey, highestSeen } = ctx;
  let m;
  try { m = JSON.parse(payload.toString('utf8')); } catch (_) { return fail('MANIFEST_NOT_JSON', 'The update list is not valid JSON.'); }
  if (!isPlainObject(m)) return fail('MANIFEST_SHAPE', 'The update list has the wrong shape.');
  // A newer kind of list than this Bridge can read: it says nothing we may act on.
  if (m.schema !== MANIFEST_SCHEMA) return fail('MANIFEST_SCHEMA', 'The update list is a kind this Bridge cannot read.');
  if (m.product !== trust.product) return fail('WRONG_PRODUCT', 'The update list is for another program.');
  if (m.line !== trust.line) return fail('WRONG_LINE', 'The update list is for another release line.');

  const offered = parseVersion(m.version);
  const running = parseVersion(currentVersion);
  if (!offered || !running) return fail('BAD_VERSION', 'The update list carries no usable version.');
  if (offered[0] !== running[0]) return fail('WRONG_LINE', 'The update list is for another release line.');

  // Older than a list this computer has already seen: refused whatever it
  // offers, also nothing (a replayed list at or below the running version must
  // not clear what is on offer, nor count as a fresh check).
  if (highestSeen && parseVersion(highestSeen) && compareVersions(m.version, highestSeen) < 0) {
    return fail('ROLLBACK', 'The update list is older than one this computer has already seen.');
  }
  if (compareVersions(m.version, currentVersion) <= 0) return { ok: true, update: null, reason: 'UP_TO_DATE', version: m.version };
  if (m.minFrom !== undefined) {
    if (!parseVersion(m.minFrom)) return fail('BAD_VERSION', 'The update list carries no usable version.');
    // This Bridge is too old to take the update by itself: the installer must do it.
    if (compareVersions(currentVersion, m.minFrom) < 0) return { ok: true, update: null, reason: 'NEEDS_INSTALLER', version: m.version };
  }

  if (!isPlainObject(m.assets)) return fail('MANIFEST_SHAPE', 'The update list has the wrong shape.');
  const a = Object.prototype.hasOwnProperty.call(m.assets, platformKey) ? m.assets[platformKey] : undefined;
  if (a === undefined) return { ok: true, update: null, reason: 'NO_BUILD_FOR_THIS_COMPUTER', version: m.version };
  if (!isPlainObject(a)) return fail('MANIFEST_SHAPE', 'The update list has the wrong shape.');
  // The address must already be in its final form ("/../" would pass a
  // starts-with test and then resolve to another repository).
  let href = '';
  try { href = new URL(a.url).href; } catch (_) { href = ''; }
  if (typeof a.url !== 'string' || href !== a.url || !a.url.startsWith(trust.assetPrefix) || !allowedUrl(a.url, trust)) {
    return fail('BAD_ADDRESS', 'The update list points somewhere this Bridge does not download from.');
  }
  if (!Number.isSafeInteger(a.size) || a.size < 1 || a.size > MAX_ASSET_BYTES) return fail('BAD_SIZE', 'The update list gives no usable size.');
  if (typeof a.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(a.sha256)) return fail('BAD_HASH', 'The update list gives no usable fingerprint.');

  return {
    ok: true,
    update: {
      version: m.version,
      url: a.url,
      size: a.size,
      sha256: a.sha256,
      published: typeof m.published === 'string' ? m.published.slice(0, 40) : '',
    },
  };
}

/** Both steps: signature, then contents. */
export function readManifest(bytes, ctx) {
  const env = verifyEnvelope(bytes, ctx.trust.keys);
  if (!env.ok) return env;
  return readRelease(env.payload, ctx);
}
