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
 *   pinako-ai-bridge-setup-*        ← CLI installer (embeds service binary)
 *   pinako-ai-bridge-setup.exe      ← Tauri GUI installer (Windows)
 *
 * Prerequisites for Stage 3:
 *   - Rust toolchain (rustup + cargo): https://rustup.rs
 *   - Run `npm install` inside installer/ once to get @tauri-apps/cli
 *
 * Usage:
 *   node setup/build.js             ← current platform only (default)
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

const buildAll        = process.argv.includes('--all');
const skipTauri       = process.argv.includes('--no-tauri') || !!testTrustFile;
const skipCliInstaller = process.argv.includes('--no-cli') || !!testTrustFile;

// The Windows signers this build trusts. Not empty = its Windows files are
// signed (see the top of this file).
const noSign = process.argv.includes('--no-sign');
function buildSigners() {
  if (!testTrustFile) return PRODUCTION_TRUST.windowsSigners;
  const t = readTestTrust(JSON.parse(fs.readFileSync(testTrustFile, 'utf8')));
  return t ? t.windowsSigners : [];
}

// Node 24 LTS via @yao-pkg/pkg (vercel/pkg is archived and capped at node18).
const TARGETS_DEFAULT = ['node24-win-x64'];
const TARGETS_ALL = [
  'node24-win-x64',
  'node24-macos-x64',
  'node24-macos-arm64',
  'node24-linux-x64',
  'node24-linux-arm64',
];
// --target <one of TARGETS_ALL> builds that one only (for example a Linux test build made on Windows).
const oneTarget = argValue('--target');
if (process.argv.includes('--target') && !TARGETS_ALL.includes(oneTarget)) {
  console.error(`--target takes one of: ${TARGETS_ALL.join(', ')}`); process.exit(1);
}
const TARGETS = oneTarget ? [oneTarget] : buildAll ? TARGETS_ALL : TARGETS_DEFAULT;

const EXE_SUFFIX = {
  'node24-win-x64':       'pinako-mcp-service.exe',
  'node24-macos-x64':     'pinako-mcp-service-mac-x64',
  'node24-macos-arm64':   'pinako-mcp-service-mac-arm64',
  'node24-linux-x64':     'pinako-mcp-service-linux-x64',
  'node24-linux-arm64':   'pinako-mcp-service-linux-arm64',
};

const CLI_INSTALLER_SUFFIX = {
  'node24-win-x64':       'pinako-ai-bridge-cli-win-x64.exe',
  'node24-macos-x64':     'pinako-ai-bridge-cli-mac-x64',
  'node24-macos-arm64':   'pinako-ai-bridge-cli-mac-arm64',
  'node24-linux-x64':     'pinako-ai-bridge-cli-linux-x64',
  'node24-linux-arm64':   'pinako-ai-bridge-cli-linux-arm64',
};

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
  for (const target of TARGETS) {
    step(`Stage 2: packaging service for ${target}...`);
    const name = EXE_SUFFIX[target];
    const out  = path.join(DIST, name);
    pkgWrap(serviceBundle, target, out);
    // Signed HERE, before anything reads it: the CLI installer (stage 2b) and
    // the GUI installer (stage 3) embed this file, and the release list
    // (setup/update-release.js sign) takes its size and SHA-256 from it.
    if (isWinTarget(target)) await signWindowsFile(out);
    console.log(`  \x1b[32m✓\x1b[0m  ${path.relative(ROOT, out)}  (${fileSizeMb(out)} MB)`);
  }

  // ── Stage 2b: CLI installer executables ───────────────────────────────────
  // The CLI installer (setup/main.js) embeds the service binary as base64
  // and is itself bundled into a standalone executable via esbuild + pkg.
  if (skipCliInstaller) {
    console.log('\n  \x1b[33m⚠\x1b[0m  --no-cli: skipping CLI installer build.');
  } else {
    for (const target of TARGETS) {
      const serviceName = EXE_SUFFIX[target];
      const serviceBinaryPath = path.join(DIST, serviceName);
      if (!fs.existsSync(serviceBinaryPath)) {
        console.log(`\n  \x1b[33m⚠\x1b[0m  Skipping CLI installer for ${target} (service binary not found)`);
        continue;
      }

      step(`Stage 2b: building CLI installer for ${target}...`);

      // Generate _service-embedded.js with the platform-correct service binary
      const serviceBase64 = fs.readFileSync(serviceBinaryPath).toString('base64');
      const embeddedJs = `export const serviceExeBase64 = '${serviceBase64}';\n`;
      fs.writeFileSync(path.join(__dirname, '_service-embedded.js'), embeddedJs, 'utf8');

      // Bundle setup/main.js with esbuild
      const cliBundle = path.join(STAGED, 'cli-installer.cjs');
      esbuildBundle('setup/main.js', cliBundle);

      // Wrap with pkg
      const cliSuffix = CLI_INSTALLER_SUFFIX[target];
      const cliOut = path.join(DIST, cliSuffix);
      pkgWrap(cliBundle, target, cliOut);
      if (isWinTarget(target)) await signWindowsFile(cliOut);
      console.log(`  \x1b[32m✓\x1b[0m  dist/${cliSuffix}  (${fileSizeMb(cliOut)} MB)`);
    }
    // Clean up generated file
    try { fs.unlinkSync(path.join(__dirname, '_service-embedded.js')); } catch {}
  }

  fs.rmSync(STAGED, { recursive: true, force: true });

  // ── Stage 3: Tauri GUI installer ──────────────────────────────────────────
  if (skipTauri) {
    console.log('\n  \x1b[33m⚠\x1b[0m  --no-tauri: skipping Tauri installer build.');
  } else {
    // Tauri can only compile for the current platform
    const hasPlatformTarget =
      (process.platform === 'win32'  && TARGETS.some(t => t.includes('win'))) ||
      (process.platform === 'linux'  && TARGETS.some(t => t.includes('linux'))) ||
      (process.platform === 'darwin' && TARGETS.some(t => t.includes('macos')));

    if (!hasPlatformTarget) {
      console.log('\n  \x1b[33m⚠\x1b[0m  Tauri step skipped (no matching target for current platform).');
    } else {
      copyWordmark();
      const setupOut = buildTauriInstaller();
      if (process.platform === 'win32') await signWindowsFile(setupOut);
    }
  }

  step('Done');
  console.log('');
  console.log('  Next steps:');
  console.log('  1. Test on a clean machine:');
  console.log('       Windows: run dist/pinako-ai-bridge-setup.exe');
  console.log('       Linux:   chmod +x dist/pinako-ai-bridge-cli-linux-x64 && ./dist/pinako-ai-bridge-cli-linux-x64');
  console.log(signTools
    ? '  2. The Windows files are signed. Mac and Linux files are not.'
    : (mustSign
      ? '  2. \x1b[31mTHE WINDOWS FILES ARE NOT SIGNED (--no-sign). Do not publish this build.\x1b[0m'
      : '  2. Sign executables before distributing'));
  console.log('  3. Upload to pinako.pro/downloads/');
  console.log('');
}

build().catch(e => {
  console.error(`\n\x1b[31mBuild failed: ${e.message}\x1b[0m\n`);
  process.exit(1);
});
