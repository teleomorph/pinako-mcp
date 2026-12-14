// The Bridge's self-update believes a release list only when it is signed by a
// built-in key, and only for this program, this release line and a newer
// version (update/manifest.js). No network; the release tool's part uses a temp folder.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sign as cryptoSign, createPrivateKey } from 'node:crypto';
import { verifyEnvelope, readRelease, readManifest, allowedUrl, compareVersions, parseVersion, SIGN_CONTEXT, MAX_MANIFEST_BYTES } from '../update/manifest.js';
import { PRODUCTION_TRUST, readTestTrust, platformKey } from '../update/trust.js';
import { makeKeyPair, buildPayload, signPayload, assetName, SELF_UPDATE_PLATFORMS } from '../setup/update-release.js';

const ours = makeKeyPair();
const spare = makeKeyPair();
const stranger = makeKeyPair();
const PREFIX = 'https://github.com/teleomorph/pinako-mcp/releases/download/';
const trust = {
  product: 'pinako-ai-bridge', line: 1,
  keys: [{ id: 'p1', x: ours.x }, { id: 'b1', x: spare.x }],
  assetPrefix: PREFIX, hosts: ['github.com'], hostSuffixes: ['.githubusercontent.com'], test: false,
};
const SHA = 'a'.repeat(64);
const asset = (over = {}) => ({ url: `${PREFIX}v1.3.9/${assetName('win32-x64')}`, size: 1000, sha256: SHA, ...over });
const payload = (over = {}) => ({ ...buildPayload({ product: 'pinako-ai-bridge', line: 1, version: '1.3.9', published: '2026-12-12T00:00:00.000Z', assets: { 'win32-x64': asset() } }), ...over });
const signed = (p, key = ours, id = 'p1') => Buffer.from(signPayload(p, key.privatePem, id), 'utf8');
const ctx = (over = {}) => ({ trust, currentVersion: '1.3.7', platformKey: 'win32-x64', ...over });
const read = (p, over) => readManifest(signed(p), ctx(over));
const code = (r) => (r.ok ? (r.update ? 'UPDATE' : r.reason) : r.code);

// ── Versions ────────────────────────────────────────────────────────────────
assert.deepEqual(parseVersion('1.3.10'), [1, 3, 10]);
for (const bad of ['v1.3.9', '1.3', '1.3.9-beta', '1.3.9.1', '', null, 139, ' 1.3.9']) assert.equal(parseVersion(bad), null, `not a version: ${bad}`);
assert.ok(compareVersions('1.3.10', '1.3.9') > 0);
assert.equal(compareVersions('1.3.9', '1.3.9'), 0);
assert.equal(compareVersions('1.3.9', 'junk'), null);

// ── A good list ─────────────────────────────────────────────────────────────
let r = read(payload());
assert.equal(code(r), 'UPDATE');
assert.deepEqual(r.update, { version: '1.3.9', url: asset().url, size: 1000, sha256: SHA, published: '2026-12-12T00:00:00.000Z' });
// The spare key is believed too: losing one key strands nobody.
assert.equal(code(readManifest(signed(payload(), spare, 'b1'), ctx())), 'UPDATE');

// ── The signature decides, before anything is read ──────────────────────────
// Signed by someone else, under our key's name or their own.
assert.equal(code(readManifest(signed(payload(), stranger, 'p1'), ctx())), 'SIGNATURE_BAD');
assert.equal(code(readManifest(signed(payload(), stranger, 'x9'), ctx())), 'SIGNATURE_MISSING');
// One byte of the list changed after signing.
{
  const env = JSON.parse(signed(payload()).toString('utf8'));
  const bytes = Buffer.from(env.signed, 'base64');
  const swapped = Buffer.from(bytes.toString('utf8').replace('1.3.9', '1.4.9'), 'utf8');
  env.signed = swapped.toString('base64');
  assert.equal(code(readManifest(Buffer.from(JSON.stringify(env)), ctx())), 'SIGNATURE_BAD');
}
// A signature our key made over the same bytes for some OTHER purpose (no context line).
{
  const bytes = Buffer.from(JSON.stringify(payload()), 'utf8');
  const sig = cryptoSign(null, bytes, createPrivateKey(ours.privatePem));
  const env = { signed: bytes.toString('base64'), signatures: [{ keyId: 'p1', sig: sig.toString('base64') }] };
  assert.equal(code(readManifest(Buffer.from(JSON.stringify(env)), ctx())), 'SIGNATURE_BAD');
  assert.ok(SIGN_CONTEXT.endsWith('\n'));
}
// No signatures, junk, wrong shapes, too big.
assert.equal(code(verifyEnvelope(Buffer.from(JSON.stringify({ signed: 'e30=', signatures: [] })), trust.keys)), 'SIGNATURE_MISSING');
assert.equal(code(verifyEnvelope(Buffer.from('not json'), trust.keys)), 'MANIFEST_NOT_JSON');
assert.equal(code(verifyEnvelope(Buffer.from('[]'), trust.keys)), 'MANIFEST_SHAPE');
assert.equal(code(verifyEnvelope(Buffer.from(JSON.stringify({ signed: 'not base64!', signatures: [] })), trust.keys)), 'MANIFEST_SHAPE');
assert.equal(code(verifyEnvelope(Buffer.alloc(MAX_MANIFEST_BYTES + 1, 32), trust.keys)), 'MANIFEST_TOO_BIG');
assert.equal(code(verifyEnvelope('a string', trust.keys)), 'MANIFEST_SHAPE');
// A Bridge with no keys believes nothing.
assert.equal(code(verifyEnvelope(signed(payload()), [])), 'NO_TRUSTED_KEYS');
// A signed list that is not a list.
assert.equal(code(readManifest(Buffer.from(signPayload([1, 2], ours.privatePem, 'p1')), ctx())), 'MANIFEST_SHAPE');

// ── Right program, right release line ───────────────────────────────────────
assert.equal(code(read(payload({ product: 'something-else' }))), 'WRONG_PRODUCT');
assert.equal(code(read(payload({ line: 2 }))), 'WRONG_LINE');
// A 2.x build offered on line 1: the first number of the version must match the running Bridge.
assert.equal(code(read(payload({ version: '2.0.0' }))), 'WRONG_LINE');
assert.equal(code(read(payload({ line: 2, version: '2.0.0' }))), 'WRONG_LINE');
assert.equal(code(read(payload({ schema: 2 }))), 'MANIFEST_SCHEMA');
assert.equal(code(read(payload({ version: 'v1.3.9' }))), 'BAD_VERSION');

// ── Never backwards ─────────────────────────────────────────────────────────
assert.equal(code(read(payload({ version: '1.3.7' }))), 'UP_TO_DATE');
assert.equal(code(read(payload({ version: '1.3.6' }))), 'UP_TO_DATE');
// Newer than the running one, but older than a list this computer already saw: a replay.
assert.equal(code(read(payload({ version: '1.3.8' }), { highestSeen: '1.3.9' })), 'ROLLBACK');
assert.equal(code(read(payload(), { highestSeen: '1.3.9' })), 'UPDATE');
assert.equal(code(read(payload(), { highestSeen: 'garbage' })), 'UPDATE');
// Too old to take it by itself.
assert.equal(code(read(payload({ minFrom: '1.3.8' }))), 'NEEDS_INSTALLER');
// ...and it says which version that was, so the Bridge can remember having seen it.
assert.equal(read(payload({ minFrom: '1.3.8' })).version, '1.3.9');
assert.equal(read(payload(), { platformKey: 'darwin-arm64' }).version, '1.3.9');
assert.equal(code(read(payload({ minFrom: '1.3.7' }))), 'UPDATE');
assert.equal(code(read(payload({ minFrom: 'soon' }))), 'BAD_VERSION');

// ── Only a build for this computer, from where builds live ──────────────────
assert.equal(code(read(payload(), { platformKey: 'darwin-arm64' })), 'NO_BUILD_FOR_THIS_COMPUTER');
assert.equal(code(read(payload(), { platformKey: 'constructor' })), 'NO_BUILD_FOR_THIS_COMPUTER');
const withAsset = (a) => read(payload({ assets: { 'win32-x64': a } }));
for (const url of [
  'https://evil.example/teleomorph/pinako-mcp/releases/download/v1.3.9/x.exe',
  'https://github.com.evil.example/teleomorph/pinako-mcp/releases/download/v1.3.9/x.exe',
  `${PREFIX}../../../../evil/repo/releases/download/v1/x.exe`,
  `${PREFIX.replace('https:', 'http:')}v1.3.9/x.exe`,
  'https://someone@github.com/teleomorph/pinako-mcp/releases/download/v1.3.9/x.exe',
  'https://github.com:8443/teleomorph/pinako-mcp/releases/download/v1.3.9/x.exe',
  'https://github.com/teleomorph/other-repo/releases/download/v1.3.9/x.exe',
  '', 42,
]) assert.equal(code(withAsset(asset({ url }))), 'BAD_ADDRESS', `address refused: ${url}`);
assert.equal(code(withAsset(asset({ size: 0 }))), 'BAD_SIZE');
assert.equal(code(withAsset(asset({ size: 1.5 }))), 'BAD_SIZE');
assert.equal(code(withAsset(asset({ size: 10 ** 12 }))), 'BAD_SIZE');
assert.equal(code(withAsset(asset({ sha256: 'A'.repeat(64) }))), 'BAD_HASH');
assert.equal(code(withAsset(asset({ sha256: 'abc' }))), 'BAD_HASH');
assert.equal(code(withAsset('a string')), 'MANIFEST_SHAPE');
assert.equal(code(read(payload({ assets: null }))), 'MANIFEST_SHAPE');

// ── Hosts ───────────────────────────────────────────────────────────────────
assert.equal(allowedUrl('https://github.com/a', trust), true);
assert.equal(allowedUrl('https://release-assets.githubusercontent.com/a', trust), true);
assert.equal(allowedUrl('https://evilgithubusercontent.com/a', trust), false);
assert.equal(allowedUrl('https://example.com/a', trust), false);
assert.equal(allowedUrl('http://github.com/a', trust), false);
assert.equal(allowedUrl('http://127.0.0.1:9/a', trust), false, 'a release never fetches from this computer');
assert.equal(allowedUrl('file:///c:/x', trust), false);
assert.equal(allowedUrl('nonsense', trust), false);
const testTrust = readTestTrust({ keys: [{ id: 't', x: ours.x }], manifestUrls: ['http://127.0.0.1:1/l'], assetPrefix: 'http://127.0.0.1:1/dl/' });
assert.equal(testTrust.test, true);
assert.equal(allowedUrl('http://127.0.0.1:1234/a', testTrust), true);
assert.equal(allowedUrl('http://example.com/a', testTrust), false, 'a test build reaches this computer, nothing else');
// Half a test file loosens nothing: it is no trust at all.
for (const bad of [null, [], {}, { keys: [] , manifestUrls: ['x'], assetPrefix: 'y' }, { keys: [{ id: 't', x: 'k' }], manifestUrls: [], assetPrefix: 'y' }, { keys: [{ id: 't', x: 'k' }], manifestUrls: ['x'] }]) {
  assert.equal(readTestTrust(bad), null);
}

// ── What ships ──────────────────────────────────────────────────────────────
assert.equal(PRODUCTION_TRUST.test, false);
assert.equal(PRODUCTION_TRUST.line, 1, 'this is the 1.x Bridge');
assert.equal(PRODUCTION_TRUST.product, 'pinako-ai-bridge');
assert.ok(Object.isFrozen(PRODUCTION_TRUST) && Object.isFrozen(PRODUCTION_TRUST.keys) && Object.isFrozen(PRODUCTION_TRUST.hosts));
for (const u of PRODUCTION_TRUST.manifestUrls) assert.equal(allowedUrl(u, PRODUCTION_TRUST), true, `list address on the host list: ${u}`);
assert.ok(PRODUCTION_TRUST.manifestUrls.every((u) => u.includes(`-${PRODUCTION_TRUST.line}.json`) || u.endsWith(`/${PRODUCTION_TRUST.line}.json`)), 'each list address is this line\'s own');
assert.equal(allowedUrl(`${PRODUCTION_TRUST.assetPrefix}v1.3.9/${assetName('win32-x64')}`, PRODUCTION_TRUST), true);
for (const k of PRODUCTION_TRUST.keys) assert.match(k.x, /^[A-Za-z0-9_-]{43}$/, 'a built-in key is 32 bytes');
assert.equal(new Set(PRODUCTION_TRUST.keys.map((k) => k.id)).size, PRODUCTION_TRUST.keys.length);
// The Windows signer: one signing profile's own identity number (never the
// "...97.1.0" every Public Trust certificate carries, which would let in any
// publisher), and a whole SHA-1 thumbprint for the root.
assert.ok(Object.isFrozen(PRODUCTION_TRUST.windowsSigners) && PRODUCTION_TRUST.windowsSigners.length >= 1, 'released Windows builds are held to a signer');
for (const s of PRODUCTION_TRUST.windowsSigners) {
  assert.ok(Object.isFrozen(s));
  assert.match(s.eku, /^1\.3\.6\.1\.4\.1\.311\.97\.\d+\.\d+\.\d+\.\d+$/, 'a signing profile\'s identity number');
  assert.ok(!s.eku.startsWith('1.3.6.1.4.1.311.97.1.'), 'not the number every Public Trust certificate carries');
  assert.match(s.rootThumbprint, /^[0-9A-F]{40}$/);
}
assert.equal(platformKey('win32', 'x64'), 'win32-x64');
assert.equal(assetName('win32-x64'), 'pinako-mcp-service-win32-x64.exe');
assert.equal(assetName('linux-x64'), 'pinako-mcp-service-linux-x64');
assert.deepEqual([...SELF_UPDATE_PLATFORMS], ['win32-x64', 'linux-x64', 'linux-arm64'], 'Windows and Linux update themselves; others only once proven');

// ── The release tool, run as it is run at a release ─────────────────────────
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pinako-release-tool-'));
  const TOOL = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'setup', 'update-release.js');
  const run = (...args) => spawnSync(process.execPath, [TOOL, ...args], { encoding: 'utf8', timeout: 60_000 });
  const keyFile = path.join(dir, 'key.pem');
  fs.writeFileSync(keyFile, ours.privatePem);
  const trustFile = path.join(dir, 'trust.json');
  fs.writeFileSync(trustFile, JSON.stringify({ keys: [{ id: 't1', x: ours.x }], manifestUrls: ['http://127.0.0.1:1/l.json'], assetPrefix: 'http://127.0.0.1:1/dl/' }));
  const build = path.join(dir, 'build.bin');
  fs.writeFileSync(build, 'a build');
  // A platform name no computer has, so the tool does not try to start the file.
  const sign = (out, ...more) => run('sign', '--trust', trustFile, '--key', keyFile, '--key-id', 't1', '--asset', `testos-x64=${build}`,
    '--out', path.join(dir, out), '--assets-out', path.join(dir, 'assets'), ...more);
  const listed = (out) => JSON.parse(Buffer.from(JSON.parse(fs.readFileSync(path.join(dir, out), 'utf8')).signed, 'base64').toString('utf8'));

  // A release that only newer Bridges may take by themselves is a valid one.
  let r = sign('a.json', '--version', '1.3.9', '--min-from', '1.3.5');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(listed('a.json').minFrom, '1.3.5');
  // So is the first version of a line, and a release nobody older may take by itself.
  assert.equal(sign('b.json', '--version', '1.0.0').status, 0);
  assert.equal(sign('c.json', '--version', '1.3.9', '--min-from', '1.3.9').status, 0);
  assert.equal(sign('d.json', '--version', '1.3.9').status, 0);
  // One that no Bridge at all could take is refused, and nothing is written.
  r = sign('e.json', '--version', '1.3.9', '--min-from', '1.4.0');
  assert.equal(r.status, 1);
  assert.equal(fs.existsSync(path.join(dir, 'e.json')), false);

  // verify: the list and the build agree.
  r = run('verify', '--trust', trustFile, '--manifest', path.join(dir, 'a.json'), '--assets', path.join(dir, 'assets'));
  assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /file matches/);
  // Asked to compare with a build that is not there: that is not a pass.
  const empty = path.join(dir, 'empty'); fs.mkdirSync(empty);
  r = run('verify', '--trust', trustFile, '--manifest', path.join(dir, 'a.json'), '--assets', empty);
  assert.equal(r.status, 1); assert.match(r.stderr, /NOT CHECKED/);
  // A different file under the right name.
  fs.writeFileSync(path.join(empty, assetName('testos-x64')), 'another build');
  r = run('verify', '--trust', trustFile, '--manifest', path.join(dir, 'a.json'), '--assets', empty);
  assert.equal(r.status, 1); assert.match(r.stderr, /NOT the file/);
  // A trust that names a Windows signer: a Windows build without that signature
  // is never listed (every installed Bridge would download it and refuse it).
  // The platform is one this computer is not, so the tool does not start the file.
  {
    const signedTrust = path.join(dir, 'trust-signed.json');
    fs.writeFileSync(signedTrust, JSON.stringify({ keys: [{ id: 't1', x: ours.x }], manifestUrls: ['http://127.0.0.1:1/l.json'], assetPrefix: 'http://127.0.0.1:1/dl/',
      windowsSigners: [{ eku: '1.3.6.1.4.1.311.97.1.2.3.4', rootThumbprint: 'AB'.repeat(20) }] }));
    const winKey = process.arch === 'arm64' ? 'win32-x64' : 'win32-arm64';
    const signedRun = (trustPath, out) => spawnSync(process.execPath, [TOOL, 'sign', '--trust', trustPath, '--key', keyFile, '--key-id', 't1', '--version', '1.3.9',
      '--asset', `${winKey}=${build}`, '--out', path.join(dir, out), '--assets-out', path.join(dir, 'assets-win')], { encoding: 'utf8', timeout: 120_000 });
    r = signedRun(signedTrust, 'f.json');
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stderr, /Windows signature/);
    assert.equal(fs.existsSync(path.join(dir, 'f.json')), false);
    assert.equal(fs.existsSync(path.join(dir, 'assets-win', assetName(winKey))), false, 'the refused build is not copied out for upload');
    // The same build under a trust that names no signer is listed as before.
    assert.equal(signedRun(trustFile, 'g.json').status, 0);
  }
  // Temp folder of this run only; nothing in it is linked anywhere.
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log('update-manifest.smoke.js: ok');
