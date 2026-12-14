// Prepares a live self-update test (driver.mjs, beside this file): fresh TEST
// keys, a test trust file, two packaged TEST builds (1.3.90 and 1.3.91) and the
// 1.3.91 list signed by the real release tool. Prints no key text.
//
//   LIVE_WORK=<empty folder outside the repo> node tests/live-update/prepare.mjs --target node24-linux-arm64
//
// --target           one of setup/build.js's targets (default: this computer's)
// --windows-signers  the test trust also demands Pinako's Windows signature (as
//                    update/trust.js does), and an unsigned 1.3.91 is built for
//                    case 8. Needs the Windows signing set-up (setup/sign-windows.js).
//
// Everything made here is TEST ONLY: test keys, a 127.0.0.1 address, builds
// that say "update-trust: TEST". Never publish any of it.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.join(HERE, '..', '..');
const { makeKeyPair } = await import(pathToFileURL(path.join(REPO, 'setup', 'update-release.js')).href);
const { PRODUCTION_TRUST } = await import(pathToFileURL(path.join(REPO, 'update', 'trust.js')).href);

const argv = process.argv.slice(2);
const argValue = (name) => { const i = argv.indexOf(name); return i === -1 ? undefined : argv[i + 1]; };
const archOf = { x64: 'x64', arm64: 'arm64' }[process.arch];
const osOf = { win32: 'win', linux: 'linux', darwin: 'macos' }[process.platform];
const target = argValue('--target') || `node24-${osOf}-${archOf}`;
const m = /^node24-(win|linux|macos)-(x64|arm64)$/.exec(target);
if (!m) { console.error(`unknown --target ${target}`); process.exit(1); }
const platformKey = `${{ win: 'win32', linux: 'linux', macos: 'darwin' }[m[1]]}-${m[2]}`;
const isWin = m[1] === 'win';
const withSigners = argv.includes('--windows-signers');
if (withSigners && !isWin) { console.error('--windows-signers is for a Windows target'); process.exit(1); }

const WORK = path.resolve(process.env.LIVE_WORK || path.join(os.tmpdir(), 'pinako-live-update'));
if (path.relative(REPO, WORK).split(path.sep)[0] !== '..' && !path.isAbsolute(path.relative(REPO, WORK))) {
  console.error(`LIVE_WORK must be outside the repo (test keys go there): ${WORK}`); process.exit(1);
}
fs.mkdirSync(WORK, { recursive: true });
const BUILDS = path.join(WORK, 'builds');
const SERVED = path.join(WORK, 'served');
for (const d of [BUILDS, SERVED]) {
  if (fs.existsSync(d) && fs.readdirSync(d).length) { console.error(`${d} is not empty: use a fresh LIVE_WORK`); process.exit(1); }
  fs.mkdirSync(d, { recursive: true });
}

// Keys and trust.
const trusted = makeKeyPair();
const stranger = makeKeyPair();
fs.writeFileSync(path.join(WORK, 'test-key-t1.pem'), trusted.privatePem, { flag: 'wx', mode: 0o600 });
fs.writeFileSync(path.join(WORK, 'untrusted-key.pem'), stranger.privatePem, { flag: 'wx', mode: 0o600 });
const trust = {
  product: 'pinako-ai-bridge',
  line: 1,
  keys: [{ id: 't1', x: trusted.x }],
  manifestUrls: ['http://127.0.0.1:37612/list.json'],
  assetPrefix: 'http://127.0.0.1:37612/dl/',
  hosts: [],
  hostSuffixes: [],
  timings: {
    firstCheckMs: 1500, tickMs: 3000, pollMs: 500, quietMs: 3000, cleanAfterMs: 8000,
    checkEveryMs: 2000, retryEveryMs: 2000, autoRetryMs: 600000, manifestTimeoutMs: 5000,
    downloadIdleMs: 15000, downloadTotalMs: 120000, selfTestMs: 90000,
  },
  ...(withSigners ? { windowsSigners: PRODUCTION_TRUST.windowsSigners } : {}),
};
const trustFile = path.join(WORK, 'test-trust.json');
fs.writeFileSync(trustFile, JSON.stringify(trust, null, 2), { flag: 'wx' });
console.log(`test keys and trust written to ${WORK} (no key text printed)`);

// Builds. setup/build.js writes a test build to dist-test/ under its own name.
const outName = { win: 'pinako-mcp-service.exe', linux: `pinako-mcp-service-linux-${m[2]}`, macos: `pinako-mcp-service-mac-${m[2]}` }[m[1]];
const ext = isWin ? '.exe' : '';
function build(version, extra, dest) {
  console.log(`\n── building ${version} for ${target} ${extra.join(' ')}`);
  execFileSync(process.execPath, ['setup/build.js', '--test-trust', trustFile, '--test-version', version, '--target', target, ...extra],
    { cwd: REPO, stdio: 'inherit' });
  fs.copyFileSync(path.join(REPO, 'dist-test', outName), path.join(BUILDS, dest));
  if (!isWin) fs.chmodSync(path.join(BUILDS, dest), 0o755);
}
build('1.3.90', [], `pinako-mcp-service-1.3.90${ext}`);
build('1.3.91', [], `pinako-mcp-service-1.3.91${ext}`);
if (withSigners) build('1.3.91', ['--no-sign'], 'unsigned-1.3.91.exe');

// The list, signed by the real release tool. It starts the build once (--diag
// and a full start) when this computer can run it, so its settings folders go
// to a throwaway folder.
const diag = path.join(WORK, 'diag');
fs.mkdirSync(diag, { recursive: true });
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('PINAKO_'))),
  APPDATA: path.join(diag, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(diag, 'AppData', 'Local'),
  USERPROFILE: diag, HOME: diag, XDG_CONFIG_HOME: path.join(diag, '.config'), XDG_DATA_HOME: path.join(diag, '.local', 'share'),
};
const tool = (args) => execFileSync(process.execPath, ['setup/update-release.js', ...args], { cwd: REPO, stdio: 'inherit', env });
tool(['sign', '--trust', trustFile, '--key', path.join(WORK, 'test-key-t1.pem'), '--key-id', 't1', '--version', '1.3.91',
  '--asset', `${platformKey}=${path.join(BUILDS, `pinako-mcp-service-1.3.91${ext}`)}`,
  '--out', path.join(SERVED, 'list-1.3.91.json'), '--assets-out', path.join(SERVED, 'v1.3.91')]);
tool(['verify', '--trust', trustFile, '--manifest', path.join(SERVED, 'list-1.3.91.json'), '--assets', path.join(SERVED, 'v1.3.91')]);
console.log(`\nready: LIVE_WORK=${WORK} PLATFORM_KEY=${platformKey} node tests/live-update/driver.mjs`);
