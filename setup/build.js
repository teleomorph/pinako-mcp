#!/usr/bin/env node
/**
 * setup/build.js
 *
 * Multi-stage build:
 *   1. esbuild  — bundles host.js + all dependencies into a single CJS file.
 *   2. pkg      — wraps the CJS bundle + Node.js runtime into a self-contained binary.
 *   2b. CLI     — builds the CLI installer (setup/main.js) with embedded service binary.
 *   3. Tauri    — compiles installer/src-tauri into the GUI installer.
 *                 The service binary is embedded via include_bytes! in Rust,
 *                 so it must exist in dist/ before this stage runs.
 *
 * Outputs (in dist/):
 *   pinako-mcp-service[.exe]        ← host.js (MCP service / Chrome NM host)
 *   pinako-ai-bridge-cli-linux-*    ← Linux installer
 *   pinako-ai-bridge-setup.exe      ← Tauri GUI installer (Windows)
 *
 * Prerequisites for Stage 3:
 *   - Rust toolchain (rustup + cargo): https://rustup.rs
 *   - Run `npm install` inside installer/ once to get @tauri-apps/cli
 *
 * Usage:
 *   node setup/build.js             ← Windows x64 (default)
 *   node setup/build.js --native-target ← current OS and processor
 *   node setup/build.js --all       ← all platforms
 *   node setup/build.js --target node24-linux-x64  ← that one platform only
 *   node setup/build.js --no-tauri  ← skip Tauri step
 *   node setup/build.js --no-cli    ← skip CLI installer step
 *
 * A TEST BUILD of the service, for trying the self-update end to end:
 *   node setup/build.js --test-trust <trust.json> [--test-version 1.3.90]
 * It trusts the test keys and test address in that file instead of
 * update/trust.js, says "update-trust: TEST" in --diag, goes to dist-test/
 * (never dist/), and builds no installer. NEVER PUBLISH ONE.
 *
 * WINDOWS CODE SIGNING (setup/sign-windows.js). When the build trusts a Windows
 * signer (`windowsSigners` in update/trust.js, or in the test trust file), an
 * installed Bridge of this build refuses an unsigned download. So the Windows
 * files are signed here: the service program right after it is made (the
 * installers embed that signed file, and the self-update serves the same one),
 * then each installer. The build FAILS if one cannot be signed.
 *   node setup/build.js --no-sign   ← leave them unsigned. Never publish that
 *                                     build: every installed Bridge refuses it.
 */

import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PRODUCTION_TRUST, readTestTrust } from '../update/trust.js';
import { findSigningTools, signAndCheck } from './sign-windows.js';
import { serviceNames, cliNames, selectTargets, runBuildTargets, obsoleteInstallers, installerUploads } from './build-targets.js';
import { invalidatePayload, makePayload } from './installer-payload.js';
import { assertSystem32Only } from './pe-load-flags.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT      = path.join(__dirname, '..');

function argValue(name) {
  const i = process.argv.indexOf(name);
  const v = i === -1 ? undefined : process.argv[i + 1];
  return (v && !v.startsWith('--')) ? v : undefined;
}
const testTrustFile = argValue('--test-trust');
const testVersion   = argValue('--test-version');
if (process.argv.includes('--test-trust') && !testTrustFile) {
  console.error('--test-trust needs a file.'); process.exit(1);
}
if (testVersion && !testTrustFile) {
  console.error('--test-version only works with --test-trust: a release takes its version from package.json.'); process.exit(1);
}

// A test build never lands where release files are picked up from.
const DIST      = path.join(ROOT, testTrustFile ? 'dist-test' : 'dist');
const STAGED    = path.join(DIST, '_staged');
const INSTALLER = path.join(ROOT, 'installer');

// The Windows signers this build trusts. Not empty = its Windows files are
// signed (see the top of this file).
const noSign = process.argv.includes('--no-sign');
function buildSigners() {
  if (!testTrustFile) return PRODUCTION_TRUST.windowsSigners;
  const t = readTestTrust(JSON.parse(fs.readFileSync(testTrustFile, 'utf8')));
  return t ? t.windowsSigners : [];
}

// Node 24 LTS via @yao-pkg/pkg (vercel/pkg is archived and capped at node18).
const args = process.argv.slice(2);
const platform = { win32: 'win', linux: 'linux', darwin: 'macos' }[process.platform];
const native = 'node24-' + platform + '-' + process.arch;
const TARGETS = selectTargets(args, native);

// ─── Helpers ──────────────────────────────────────────────────────────────────

function run(cmd, opts = {}) {
  console.log(`  \x1b[2m$ ${cmd}\x1b[0m`);
  execSync(cmd, { stdio: 'inherit', cwd: ROOT, ...opts });
}

// Retry-once wrapper for the two stages that can flake on Windows: AV/indexer
// briefly locks large freshly-written artifacts (pkg hits EBUSY rewriting
// them), and the Tauri compile of the ~90 MB embedded payload can OOM under
// ambient memory pressure. One retry after a pause clears both in practice.
function runWithRetry(cmd, opts = {}) {
  try {
    run(cmd, opts);
  } catch (e) {
    console.log(`  \x1b[33m⚠\x1b[0m  Command failed (${e.message.split('\n')[0]}); retrying once in 15s...`);
    execSync(process.platform === 'win32' ? 'timeout /t 15 /nobreak >nul' : 'sleep 15', { stdio: 'ignore', shell: true });
    run(cmd, opts);
  }
}

function step(msg) {
  console.log(`\n\x1b[1m\x1b[36m${msg}\x1b[0m`);
}

function fileSizeMb(p) {
  return (fs.statSync(p).size / 1024 / 1024).toFixed(1);
}

// ─── Stage 1: esbuild ─────────────────────────────────────────────────────────

function esbuildBundle(entryPoint, outFile) {
  run(
    `npx esbuild "${entryPoint}"` +
    ` --bundle` +
    ` --platform=node` +
    ` --format=cjs` +
    ` --tree-shaking=true` +
    ` --minify` +
    ` --outfile="${outFile}"`
  );
}

// The service bundle of a TEST BUILD: the same bundle, with the test trust
// object compiled in (host.js reads __PINAKO_TEST_TRUST__) and, when asked, a
// different version number, so two builds can stand in for "old" and "new"
// without touching package.json.
async function esbuildTestBundle(entryPoint, outFile) {
  const { readTestTrust } = await import('../update/trust.js');
  const trust = JSON.parse(fs.readFileSync(testTrustFile, 'utf8'));
  if (!readTestTrust(trust)) throw new Error(`${testTrustFile} is not a usable test trust file (it needs keys, manifestUrls and assetPrefix).`);
  if (testVersion && !/^\d+\.\d+\.\d+$/.test(testVersion)) throw new Error('--test-version is X.Y.Z.');
  const esbuild = await import('esbuild');
  const rootPkg = path.join(ROOT, 'package.json');
  await esbuild.build({
    entryPoints: [path.join(ROOT, entryPoint)],
    bundle: true, platform: 'node', format: 'cjs', treeShaking: true, minify: true,
    outfile: outFile,
    define: { __PINAKO_TEST_TRUST__: JSON.stringify(trust) },
    plugins: testVersion ? [{
      name: 'test-version',
      setup(b) {
        b.onLoad({ filter: /package\.json$/ }, (args) => {
          if (path.resolve(args.path) !== rootPkg) return undefined;
          const pkgJson = JSON.parse(fs.readFileSync(rootPkg, 'utf8'));
          return { contents: JSON.stringify({ ...pkgJson, version: testVersion }), loader: 'json' };
        });
      },
    }] : [],
  });
}

// ─── Stage 2: pkg ─────────────────────────────────────────────────────────────

function pkgWrap(bundleFile, target, outFile) {
  runWithRetry(
    `npx pkg "${bundleFile}"` +
    ` --target ${target}` +
    ` --output "${outFile}"` +
    ` --no-bytecode` +
    ` --public`
  );
}

// ─── Stage 2.5: copy wordmark for Tauri frontend ──────────────────────────────

function copyWordmark() {
  const src  = path.join(ROOT, '..', 'Pinako', 'assets', 'images',
    'Pinako wordmark no padding 1200 alpha outline.png');
  const dest = path.join(INSTALLER, 'src', 'images', 'wordmark.png');
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
  console.log(`  \x1b[32m✓\x1b[0m  installer/src/images/wordmark.png`);
}

// ─── Stage 3: Tauri installer ─────────────────────────────────────────────────

function buildTauriInstaller() {
  // Ensure installer npm deps are present (@tauri-apps/cli)
  if (!fs.existsSync(path.join(INSTALLER, 'node_modules'))) {
    step('Stage 3a: installing Tauri CLI...');
    run('npm install', { cwd: INSTALLER });
  }

  step('Stage 3: building Tauri installer...');
  runWithRetry('npx tauri build', { cwd: INSTALLER });

  // Copy the release binary to dist/
  const targetDir = path.join(INSTALLER, 'src-tauri', 'target', 'release');
  let tauriExe, setupOut;

  if (process.platform === 'win32') {
    tauriExe = path.join(targetDir, 'pinako-installer.exe');
    setupOut = path.join(DIST, 'pinako-ai-bridge-setup.exe');
  } else {
    tauriExe = path.join(targetDir, 'pinako-installer');
    const suffix = process.platform === 'linux' ? 'linux' : 'mac';
    setupOut = path.join(DIST, `pinako-ai-bridge-setup-${suffix}`);
  }

  // People start this file from Downloads, where a web page can leave files.
  // It must take its imported DLLs from System32 only, or a planted DLL runs
  // (installer/src-tauri/build.rs puts the setting in). Check the finished
  // file itself: one that lost the setting never reaches dist/.
  if (process.platform === 'win32') {
    assertSystem32Only(fs.readFileSync(tauriExe), path.basename(tauriExe));
  }

  fs.copyFileSync(tauriExe, setupOut);
  // Set executable permission on Linux/macOS
  if (process.platform !== 'win32') {
    fs.chmodSync(setupOut, 0o755);
  }
  console.log(`  \x1b[32m✓\x1b[0m  dist/${path.basename(setupOut)}  (${fileSizeMb(setupOut)} MB)`);
  return setupOut;
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function build() {
  step('Pinako AI Bridge — Build');

  fs.mkdirSync(DIST,   { recursive: true });
  fs.mkdirSync(STAGED, { recursive: true });
  const service = path.join(DIST, serviceNames['node24-win-x64']);
  invalidatePayload(service);
  const made = [];
  for (const name of obsoleteInstallers(fs.readdirSync(DIST))) {
    console.log('  Ignoring old installer: ' + name);
  }

  // ── Windows code signing: decided before the long stages, so that a missing
  //    tool or settings file stops the build now and not ten minutes in ──────
  const signers = buildSigners();
  const mustSign = signers.length > 0 && TARGETS.some((t) => t.includes('-win-'));
  let signTools = null;
  if (mustSign && noSign) {
    console.log('\n  \x1b[41m\x1b[37m NOT SIGNED \x1b[0m  --no-sign: the Windows files of this build carry no signature. Never publish it: every installed Bridge refuses an unsigned update.\n');
  } else if (mustSign) {
    if (process.platform !== 'win32') {
      throw new Error('The Windows files of this build must be signed, and only a Windows computer can sign them. Build there, or pass --no-sign for a build that is never published.');
    }
    signTools = findSigningTools();
  }
  const signWindowsFile = async (file) => {
    if (!signTools) return;
    await signAndCheck(file, signers, signTools);
    console.log(`  \x1b[32m✓\x1b[0m  signed, and it passes the Bridge's own check: ${path.relative(ROOT, file)}`);
  };
  const isWinTarget = (target) => target.includes('-win-');

  // ── Stage 1: bundle host.js with esbuild ──────────────────────────────────
  step('Stage 1: bundling with esbuild...');

  const serviceBundle = path.join(STAGED, 'host.cjs');
  if (testTrustFile) {
    console.log(`\n  \x1b[41m\x1b[37m TEST BUILD \x1b[0m  trust: ${testTrustFile}${testVersion ? `, version ${testVersion}` : ''}. Output: dist-test/. Never publish it.\n`);
    await esbuildTestBundle('host.js', serviceBundle);
  } else {
    esbuildBundle('host.js', serviceBundle);
  }
  console.log(`  \x1b[32m✓\x1b[0m  host.js → _staged/host.cjs`);

  // ── Stage 2: wrap with pkg (once per target) ──────────────────────────────
  async function packageService(target) {
    step(`Stage 2: packaging service for ${target}...`);
    const name = serviceNames[target];
    const out  = path.join(DIST, name);
    pkgWrap(serviceBundle, target, out);
    // Signed HERE, before anything reads it: the CLI installer (stage 2b) and
    // the GUI installer (stage 3) embed this file, and the release list
    // (setup/update-release.js sign) takes its size and SHA-256 from it.
    if (isWinTarget(target)) await signWindowsFile(out);
    made.push(name);
    console.log(`  \x1b[32m✓\x1b[0m  ${path.relative(ROOT, out)}  (${fileSizeMb(out)} MB)`);
  }

  async function packageCli(target) {
    step('Stage 2b: building CLI installer for ' + target + '...');
    const binary = fs.readFileSync(path.join(DIST, serviceNames[target]));
    const generated = path.join(__dirname, '_service-embedded.js');
    const cliBundle = path.join(STAGED, 'cli-installer.cjs');
    const cliOut = path.join(DIST, cliNames[target]);
    try {
      fs.writeFileSync(generated, "export const serviceExeBase64 = '" + binary.toString('base64') + "';\n");
      esbuildBundle('setup/main.js', cliBundle);
      pkgWrap(cliBundle, target, cliOut);
      made.push(cliNames[target]);
    } finally {
      fs.rmSync(generated, { force: true });
    }
  }

  async function packageGui(target) {
    copyWordmark();
    if (isWinTarget(target)) {
      step('Checking Windows installer payload...');
      makePayload(service);
    }
    const out = buildTauriInstaller();
    if (isWinTarget(target)) {
      await signWindowsFile(out);
      assertSystem32Only(fs.readFileSync(out), path.basename(out));
    }
    made.push(path.basename(out));
  }

  try {
    await runBuildTargets(args, native, {
      service: packageService, cli: packageCli, gui: packageGui,
      skip: reason => console.log('  Skipping: ' + reason),
    });
  } catch (err) {
    invalidatePayload(service);
    throw err;
  } finally {
    fs.rmSync(STAGED, { recursive: true, force: true });
  }

  step('Done');
  console.log('  Files made this run: ' + made.join(', '));
  if (testTrustFile || noSign) {
    console.log('  Test or unsigned build. Do not publish.');
    return;
  }
  console.log('  Installers for release: ' + installerUploads(made).join(', '));
}

build().catch(e => {
  console.error(`\n\x1b[31mBuild failed: ${e.message}\x1b[0m\n`);
  process.exit(1);
});
