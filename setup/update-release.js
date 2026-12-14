#!/usr/bin/env node
/**
 * setup/update-release.js
 *
 * The release side of the Bridge's self-update (update/updater.js): make the
 * signing keys, and write the signed release list an installed Bridge reads.
 * How and when to run it: docs/bridge-auto-update.md in the extension repo.
 *
 *   node setup/update-release.js keygen --out <folder outside any repo> [--id p1]
 *   node setup/update-release.js sign --key <private key file> --key-id p1
 *        --version 1.3.7 --tag v1.3.7 --asset win32-x64=dist/pinako-mcp-service.exe
 *        [--min-from 1.3.7] [--out updates/bridge-1.json] [--trust <test trust file>]
 *   node setup/update-release.js verify --manifest updates/bridge-1.json [--assets dist/update-assets]
 *
 * THE PRIVATE KEY NEVER GOES IN A REPO. This repo is public. `keygen` refuses
 * to write inside one, and `sign` only reads the file it is pointed at.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SIGN_CONTEXT, MANIFEST_SCHEMA, verifyEnvelope, readRelease, parseVersion, compareVersions } from '../update/manifest.js';
import { PRODUCTION_TRUST, readTestTrust, trustLineOf } from '../update/trust.js';
import { checkWindowsSignature } from '../update/authenticode.js';
import { runStartTest } from '../update/updater.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');

// The computers whose Bridge may update itself. Every other one stays on the
// "download the update" notice until its build can be swapped safely (macOS is
// not signed or notarized yet). Linux was proven end to end with packaged test
// builds (tests/live-update/): x64 in WSL on 2026-12-13, arm64 and x64 on
// GitHub's own runners on 2026-12-14 (.github/workflows/live-self-update.yml).
export const SELF_UPDATE_PLATFORMS = Object.freeze(['win32-x64', 'linux-x64', 'linux-arm64']);

/** The name a build is published under: pinako-mcp-service-win32-x64.exe */
export function assetName(platformKey) {
  return `pinako-mcp-service-${platformKey}${platformKey.startsWith('win32-') ? '.exe' : ''}`;
}

export function makeKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    x: publicKey.export({ format: 'jwk' }).x,
    privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  };
}

export function publicXOf(privatePem) {
  return createPublicKey(createPrivateKey(privatePem)).export({ format: 'jwk' }).x;
}

export function sha256File(file) {
  const h = createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      h.update(buf.subarray(0, n));
    }
  } finally { fs.closeSync(fd); }
  return h.digest('hex');
}

/** The list itself, before signing. `assets`: { 'win32-x64': { url, size, sha256 } } */
export function buildPayload({ product, line, version, published, minFrom, assets }) {
  const p = { schema: MANIFEST_SCHEMA, product, line, version, published };
  if (minFrom) p.minFrom = minFrom;
  p.assets = assets;
  return p;
}

/** The file an installed Bridge downloads: the list's exact bytes plus a signature over them. */
export function signPayload(payload, privatePem, keyId) {
  const bytes = Buffer.from(JSON.stringify(payload), 'utf8');
  const sig = cryptoSign(null, Buffer.concat([Buffer.from(SIGN_CONTEXT, 'utf8'), bytes]), createPrivateKey(privatePem));
  return JSON.stringify({ signed: bytes.toString('base64'), signatures: [{ keyId, sig: sig.toString('base64') }] }, null, 2) + '\n';
}

// ── Command line ─────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const out = { _: [], asset: [], 'allow-platform': [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { out._.push(a); continue; }
    const name = a.slice(2);
    const next = argv[i + 1];
    const value = (next !== undefined && !next.startsWith('--')) ? argv[++i] : true;
    if (Array.isArray(out[name])) out[name].push(value); else out[name] = value;
  }
  return out;
}

const die = (msg) => { console.error(`\n  \x1b[31m${msg}\x1b[0m\n`); process.exit(1); };

function insideARepo(dir) {
  let d = path.resolve(dir);
  for (;;) {
    if (fs.existsSync(path.join(d, '.git'))) return d;
    const up = path.dirname(d);
    if (up === d) return null;
    d = up;
  }
}

function loadTrust(args) {
  if (!args.trust) return PRODUCTION_TRUST;
  const t = readTestTrust(JSON.parse(fs.readFileSync(String(args.trust), 'utf8')));
  if (!t) die(`${args.trust} is not a usable test trust file.`);
  return t;
}

function cmdKeygen(args) {
  if (typeof args.out !== 'string') die('keygen needs --out <folder outside any repo>.');
  const dir = path.resolve(args.out);
  const repo = insideARepo(dir);
  if (repo) die(`Refusing to write a private key inside a repo (${repo}). Pick a folder outside every repo.`);
  const id = typeof args.id === 'string' ? args.id : 'p1';
  if (!/^[a-z0-9-]{1,16}$/.test(id)) die('--id is a short name: lower-case letters, digits, dashes.');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `bridge-update-${id}.pem`);
  const { x, privatePem } = makeKeyPair();
  // 'wx': never over a key that exists. Losing a key that Bridges trust strands them.
  try { fs.writeFileSync(file, privatePem, { flag: 'wx', mode: 0o600 }); } catch (e) {
    die(e.code === 'EEXIST' ? `${file} already exists. A key is never overwritten; use another --id.` : `Could not write ${file}: ${e.message}`);
  }
  console.log(`\n  Private key: ${file}\n  Keep it out of every repo and keep a copy somewhere safe.\n`);
  console.log('  Paste this line into `keys` in update/trust.js:\n');
  console.log(`    Object.freeze({ id: '${id}', x: '${x}' }),\n`);
}

function diagOf(file) {
  try {
    return execFileSync(file, ['--diag'], { encoding: 'utf8', timeout: 120_000, windowsHide: true }).split(/\r?\n/).map((l) => l.trim());
  } catch (e) { die(`${file} --diag did not run: ${e.message}`); return []; }
}

async function cmdSign(args) {
  const trust = loadTrust(args);
  const version = String(args.version || '');
  if (!parseVersion(version)) die('sign needs --version X.Y.Z.');
  const tag = typeof args.tag === 'string' ? args.tag : `v${version}`;
  if (!/^[A-Za-z0-9._-]+$/.test(tag)) die('--tag has characters a release tag cannot carry.');
  if (typeof args.key !== 'string') die('sign needs --key <private key file>.');
  const keyId = typeof args['key-id'] === 'string' ? args['key-id'] : '';
  if (!keyId) die('sign needs --key-id (the id this key has in update/trust.js).');
  if (args['min-from'] !== undefined && !parseVersion(String(args['min-from']))) die('--min-from is a version X.Y.Z.');
  if (parseVersion(version)[0] !== trust.line && !trust.test) die(`Version ${version} is not on release line ${trust.line}.`);

  const privatePem = fs.readFileSync(args.key, 'utf8');
  const x = publicXOf(privatePem);
  const known = trust.keys.find((k) => k.id === keyId);
  if (!known || known.x !== x) {
    die(`This private key is not the one update/trust.js lists as '${keyId}'. No installed Bridge would believe the list.`);
  }

  if (args.asset.length === 0) die('sign needs at least one --asset <platform>=<file>, for example --asset win32-x64=dist/pinako-mcp-service.exe');
  const out = path.resolve(ROOT, typeof args.out === 'string' ? args.out : `updates/bridge-${trust.line}.json`);
  const assetsDir = path.resolve(ROOT, typeof args['assets-out'] === 'string' ? args['assets-out'] : 'dist/update-assets');
  fs.mkdirSync(assetsDir, { recursive: true });

  const assets = {};
  for (const spec of args.asset) {
    const eq = String(spec).indexOf('=');
    if (eq < 1) die(`--asset ${spec}: write it as <platform>=<file>.`);
    const key = String(spec).slice(0, eq);
    const file = path.resolve(ROOT, String(spec).slice(eq + 1));
    if (!/^[a-z0-9]+-[a-z0-9]+$/.test(key)) die(`--asset ${spec}: the platform looks like win32-x64.`);
    if (!SELF_UPDATE_PLATFORMS.includes(key) && !args['allow-platform'].includes(key) && !trust.test) {
      die(`${key} does not update itself yet (only ${SELF_UPDATE_PLATFORMS.join(', ')}). Leave it out, or pass --allow-platform ${key} once that platform has been proven.`);
    }
    if (!fs.existsSync(file)) die(`${file} does not exist. Build first.`);
    // A Windows build must carry the signing identity installed Bridges demand
    // (windowsSigners), checked the way they check it. Listed without it, every
    // Bridge would download the build and refuse it.
    if (key.startsWith('win32-') && Array.isArray(trust.windowsSigners) && trust.windowsSigners.length > 0) {
      if (process.platform !== 'win32') die(`${file} must carry Pinako's Windows signature, and only a Windows computer can check that. Sign the list there.`);
      const sig = await checkWindowsSignature(file, trust.windowsSigners, { requireTimestamp: true });
      if (!sig || sig.ok !== true) {
        die(`${file} does not carry the Windows signature installed Bridges demand (${(sig && sig.code) || 'no answer'}): ${(sig && sig.message) || ''} Build it with setup/build.js, without --no-sign, and sign the list again.`);
      }
    }
    // A build that can run here must say it is the right version and a real one.
    // Only after the signature check above: nothing is started that an installed
    // Bridge would refuse to start (docs/bridge-auto-update.md, rule 1).
    if (key === `${process.platform}-${process.arch}`) {
      const diag = diagOf(file);
      if (!diag.includes(`version: ${version}`)) die(`${file} is not version ${version} (its --diag says: ${diag.find((l) => l.startsWith('version:')) || 'nothing'}).`);
      const wanted = trustLineOf(trust);
      if (!diag.includes(wanted)) die(`${file} --diag does not say "${wanted}". ${trust.test ? '' : 'A test build must never be published.'}`);
      // --diag ends early in the program. Started the way the browser starts it
      // (a spare port, a throwaway folder), it must come up, as every installed
      // Bridge will also require before it swaps it in.
      try { await runStartTest(file, 60_000); } catch (e) { die(`${file} did not come up as a Bridge: ${e.message}`); }
    }
    const name = assetName(key);
    fs.copyFileSync(file, path.join(assetsDir, name));
    assets[key] = { url: `${trust.assetPrefix}${tag}/${name}`, size: fs.statSync(file).size, sha256: sha256File(file) };
  }

  // Never sign a list that offers less than the one already published.
  if (fs.existsSync(out) && !args.force) {
    const prev = verifyEnvelope(fs.readFileSync(out), trust.keys);
    if (prev.ok) {
      let prevVersion = '';
      try { prevVersion = JSON.parse(prev.payload.toString('utf8')).version; } catch (_) {}
      if (parseVersion(prevVersion) && compareVersions(version, prevVersion) < 0) {
        die(`${path.relative(ROOT, out)} already offers ${prevVersion}. Signing ${version} over it would be a step back (--force to do it anyway).`);
      }
    }
  }

  const payload = buildPayload({
    product: trust.product, line: trust.line, version,
    published: new Date().toISOString(),
    minFrom: args['min-from'] !== undefined ? String(args['min-from']) : undefined,
    assets,
  });
  const text = signPayload(payload, privatePem, keyId);

  // Read it back the way a Bridge would: as the oldest Bridge the list lets
  // in (--min-from, else the first version of this line). When that Bridge is
  // older than this release it must be offered the build; when it is not
  // (X.0.0 itself, or --min-from equal to the version) the list must at least
  // be read without a refusal.
  const check = verifyEnvelope(Buffer.from(text, 'utf8'), trust.keys);
  if (!check.ok) die(`The list just written does not verify (${check.code}). Nothing was saved.`);
  const probe = args['min-from'] !== undefined ? String(args['min-from']) : `${parseVersion(version)[0]}.0.0`;
  if (compareVersions(probe, version) > 0) die(`--min-from ${probe} is newer than the version being released (${version}): no Bridge could take it.`);
  for (const key of Object.keys(assets)) {
    const r = readRelease(check.payload, { trust, currentVersion: probe, platformKey: key });
    const wantsUpdate = compareVersions(probe, version) < 0;
    if (!r.ok || (wantsUpdate && !r.update)) die(`The list just written would be refused for ${key} (${r.code || r.reason}). Nothing was saved.`);
  }

  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, text, 'utf8');
  console.log(`\n  Signed list: ${path.relative(ROOT, out)}  (version ${version}, key ${keyId})`);
  for (const [key, a] of Object.entries(assets)) console.log(`    ${key}: ${a.size} bytes, sha256 ${a.sha256}`);
  console.log(`\n  Upload these with the release ${tag}, BEFORE the list is pushed:`);
  for (const key of Object.keys(assets)) console.log(`    ${path.relative(ROOT, path.join(assetsDir, assetName(key)))}`);
  console.log('');
}

function cmdVerify(args) {
  const trust = loadTrust(args);
  if (typeof args.manifest !== 'string') die('verify needs --manifest <file>.');
  const env = verifyEnvelope(fs.readFileSync(args.manifest), trust.keys);
  if (!env.ok) die(`NOT VALID (${env.code}): ${env.message}`);
  const payload = JSON.parse(env.payload.toString('utf8'));
  console.log(`\n  Signature good (key ${env.keyId}).`);
  console.log(`  ${payload.product}, line ${payload.line}, version ${payload.version}, published ${payload.published}`);
  const missing = [];
  for (const [key, a] of Object.entries(payload.assets || {})) {
    let note = '';
    if (typeof args.assets === 'string') {
      const file = path.join(path.resolve(args.assets), assetName(key));
      if (!fs.existsSync(file)) { note = '  (FILE NOT FOUND HERE)'; missing.push(file); }
      else if (fs.statSync(file).size !== a.size || sha256File(file) !== a.sha256) die(`${file} is NOT the file the list describes.`);
      else note = '  (file matches)';
    }
    console.log(`    ${key}: ${a.url}${note}`);
  }
  // Asked to compare the files and one is not there: that is not a pass.
  if (missing.length) die(`NOT CHECKED: ${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} not there, so the list could not be compared with the build${missing.length === 1 ? '' : 's'}.`);
  console.log('');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];
  if (cmd === 'keygen') cmdKeygen(args);
  else if (cmd === 'sign') cmdSign(args).catch((e) => die((e && e.message) || String(e)));
  else if (cmd === 'verify') cmdVerify(args);
  else die('Usage: node setup/update-release.js keygen | sign | verify   (see the top of this file)');
}
