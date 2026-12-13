#!/usr/bin/env node
/**
 * setup/main.js — Pinako AI Bridge installer entry point
 *
 * Bundled into pinako-ai-bridge-setup.exe via pkg.
 * Runs in a console window. Non-technical users double-click and follow prompts.
 *
 * Flow:
 *   1. Banner
 *   2. Install service + native host
 *   3. First install: detect AI clients, ask, configure them.
 *      Update: refresh the apps already connected, leave the rest alone, then
 *      offer to connect more (none chosen beforehand).
 *   4. Show summary + copy URL to clipboard
 */

import readline from 'node:readline';
import fs from 'node:fs';
import { execSync, spawnSync } from 'node:child_process';
import { installNativeHost } from './native-host.js';
import { detectClients } from './detect.js';
import { configureClients, refreshClients } from './configure.js';
import { PINAKO_DIR, SERVICE_PATH, PLATFORM } from './paths.js';
import { replaceBinary, stopProcesses, deleteOldCopies, hasProgram } from './replace-binary.js';
import { readOrCreateToken, rotateToken, buildMcpUrl, TOKEN_PATH } from './token.js';
// serviceExeBase64 is injected at build time by setup/build.js
// (generates setup/_service-embedded.js before running esbuild)
import { serviceExeBase64 } from './_service-embedded.js';

// Windows looks for a bare program name ("cmd", "reg", "clip", "claude") in the
// CURRENT folder before anywhere else, and so does cmd for what it is asked to
// run. An installer is usually started from Downloads, where any web page can
// leave a file. This is Windows's own switch for "never the current folder";
// every program started from here inherits it.
if (process.platform === 'win32') process.env.NoDefaultCurrentDirectoryInExePath = '1';

// ─── Terminal colors (no deps — just ANSI codes) ──────────────────────────────
const c = {
  reset:  '\x1b[0m',
  bold:   '\x1b[1m',
  dim:    '\x1b[2m',
  green:  '\x1b[32m',
  red:    '\x1b[31m',
  yellow: '\x1b[33m',
  cyan:   '\x1b[36m',
  white:  '\x1b[37m',
};

const ok  = `${c.green}✓${c.reset}`;
const err = `${c.red}✗${c.reset}`;
const dot = `${c.dim}·${c.reset}`;

function bold(s)   { return `${c.bold}${s}${c.reset}`; }
function dim(s)    { return `${c.dim}${s}${c.reset}`; }
function green(s)  { return `${c.green}${s}${c.reset}`; }
function yellow(s) { return `${c.yellow}${s}${c.reset}`; }
function cyan(s)   { return `${c.cyan}${s}${c.reset}`; }

// ─── Readline helpers ─────────────────────────────────────────────────────────
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

function ask(question) {
  return new Promise(resolve => rl.question(question, resolve));
}

function pressAnyKey() {
  return new Promise(resolve => {
    process.stdin.setRawMode?.(true);
    process.stdin.resume();
    process.stdin.once('data', () => {
      process.stdin.setRawMode?.(false);
      resolve();
    });
  });
}

// ─── Clipboard helper (cross-platform) ───────────────────────────────────────
function copyToClipboard(text) {
  const t = text.trim();
  try {
    if (PLATFORM === 'win32') {
      execSync(`echo ${t} | clip`, { stdio: 'pipe' });
      return true;
    }
    if (PLATFORM === 'darwin') {
      execSync(`echo -n '${t}' | pbcopy`, { stdio: 'pipe' });
      return true;
    }
    // Linux: try xclip, xsel, wl-copy in order
    const cmds = [
      `echo -n '${t}' | xclip -selection clipboard`,
      `echo -n '${t}' | xsel --clipboard --input`,
      `echo -n '${t}' | wl-copy`,
    ];
    for (const cmd of cmds) {
      try {
        execSync(cmd, { stdio: 'pipe', timeout: 2000 });
        return true;
      } catch {}
    }
    return false;
  } catch {
    return false;
  }
}

// ─── Main ─────────────────────────────────────────────────────────────────────
async function main() {
  console.clear();

  // Banner
  console.log('');
  console.log(bold(cyan('  ╔══════════════════════════════════════════╗')));
  console.log(bold(cyan('  ║') + bold('  Pinako AI Bridge — Setup               ') + bold(cyan('║'))));
  console.log(bold(cyan('  ║') + dim('  Connect your AI apps to Pinako          ') + bold(cyan('║'))));
  console.log(bold(cyan('  ╚══════════════════════════════════════════╝')));
  console.log('');

  // Asked before anything is installed: the Bridge is already here, or an app
  // is already connected to it. Either way the person's own choices stand.
  const isUpdate = hasProgram(SERVICE_PATH) || detectClients().some(c => c.connected === 'yes');

  // ── Step 1: Extract service binary ──────────────────────────────────────────
  // Swap the new binary in, THEN stop the old one (replace-binary.js). On a
  // failure nothing else runs: going on used to look like a finished update.
  let serviceError = null;
  for (;;) {
    process.stdout.write('  Installing Pinako MCP service...  ');
    try {
      fs.mkdirSync(PINAKO_DIR, { recursive: true });
      replaceBinary(SERVICE_PATH, Buffer.from(serviceExeBase64, 'base64'));
      serviceError = null;
      process.exitCode = 0;
      console.log(ok);
    } catch (e) {
      serviceError = e;
      console.log(err);
      console.log('');
      const state = fs.existsSync(SERVICE_PATH)
        ? 'The AI Bridge was not updated. Your current version is still in place.'
        : 'The AI Bridge was not installed.';
      console.log(yellow(`  ${state}`));
      console.log(yellow('  Try again after your next system reboot, or close your browsers and AI apps, then try again.'));
      console.log(dim(`  Details: ${e.message}`));
      console.log('');
    }
    if (!serviceError) break;
    process.exitCode = 1; // Ctrl+D at the question ends the program here
    if (!process.stdin.isTTY) process.exit(1);
    const again = await ask('  Try again? [Y/n]  ');
    if (again.trim().toLowerCase() === 'n') process.exit(1);
    console.log('');
  }
  if (!stopProcesses(SERVICE_PATH)) {
    console.log(yellow('  ⚠  The old AI Bridge is still running. Restart your browser and AI apps to switch to the new one.'));
  }
  deleteOldCopies(SERVICE_PATH);

  // ── Step 1b: Create the local access token (ai-todo #67) ──────────────────
  // Must run BEFORE configureClients, which bakes the token into every URL
  // it writes. A failure here is non-fatal: clients get a tokenless URL (which
  // the Bridge answers with "re-run the installer", #67 Tier C) rather than
  // the install failing outright.
  process.stdout.write('  Creating local access token...  ');
  if (readOrCreateToken()) {
    console.log(ok);
  } else {
    console.log(err);
    console.log(yellow(`  ⚠  Could not write ${TOKEN_PATH}`));
    console.log(dim('     Apps will not reach your Pinako data until you run the installer again.'));
  }

  // ── Step 2: Register native host ──────────────────────────────────────────
  process.stdout.write('  Registering browser connector...  ');
  const nhResult = installNativeHost();
  if (nhResult.ok) {
    console.log(ok);
  } else {
    console.log(err);
    console.log('');
    // Non-fatal if ext ID not set yet (dev build); warn and continue
    if (nhResult.error.includes('Extension ID not set')) {
      console.log(yellow('  ⚠  Extension ID not configured — browser connector skipped.'));
      console.log(dim('     Set PINAKO_EXT_ID or update PROD_EXT_ID in native-host.js.'));
    } else {
      console.log(`  ${c.red}Error: ${nhResult.error}${c.reset}`);
    }
  }

  if (isUpdate) {
    await updateApps();
    return;
  }

  // ── Step 2: Detect AI clients ─────────────────────────────────────────────
  console.log('');
  console.log(bold('  Detected AI apps on this computer:'));
  console.log('');

  const clients = detectClients();
  const found = clients.filter(c => c.found);
  const notFound = clients.filter(c => !c.found);

  found.forEach(c => {
    const note = c.note ? dim(`  (${c.note})`) : '';
    console.log(`    ${ok}  ${c.label}${note}`);
  });
  notFound.forEach(c => {
    console.log(`    ${dot}  ${dim(c.label + '  (not found)')}`);
  });

  console.log('');

  if (found.length === 0) {
    console.log(yellow('  No supported AI apps found on this machine.'));
    console.log(dim('  Install Claude Code, Claude Desktop, Cursor, ChatGPT-Codex, VS Code (Copilot),'));
    console.log(dim('  Antigravity, Grok Build, Kimi Code, OpenClaw, Hermes, Cline, or Zoo Code'));
    console.log(dim('  then re-run this installer.'));
    console.log('');
    await showFinalInstructions();
    await finish();
    return;
  }

  // ── Step 3: Prompt for confirmation ──────────────────────────────────────
  // For MVP: configure all found clients. In future: checkbox per client.
  const answer = await ask(`  Configure all ${found.length} detected app(s)? [Y/n]  `);
  const confirmed = answer.trim().toLowerCase() !== 'n';
  console.log('');

  if (!confirmed) {
    console.log(dim('  Skipped client configuration.'));
    console.log('');
    await showFinalInstructions();
    await finish();
    return;
  }

  // ── Step 4: Configure clients ─────────────────────────────────────────────
  connectApps(found);

  // ── Step 5: Final instructions ─────────────────────────────────────────────
  await showFinalInstructions();

  // ── Step 6: Restart prompt ────────────────────────────────────────────────
  if (found.length > 0) {
    console.log(dim('  Restart any configured apps to pick up the new settings.'));
    console.log('');
  }

  await finish();
}

// Connect the given apps, and say how each one went.
function connectApps(clients) {
  const results = configureClients(clients);

  console.log(bold('  Configuring apps:'));
  console.log('');

  let anyFailed = false;
  for (const { client, ok: success, error } of results) {
    if (success) {
      console.log(`    ${ok}  ${client.label}`);
    } else {
      console.log(`    ${err}  ${client.label}  ${c.red}— ${error}${c.reset}`);
      anyFailed = true;
    }
  }

  // Claude Code gets one more artifact than the other clients: a small plugin
  // in the user's own skills directory that hands an AI session the context for
  // the folder it started in. The service binary does the work (see
  // --install-claude-plugin), so the five install rules live in exactly one
  // place instead of being copied into every installer.
  //
  // Only after Claude Code itself was configured, and never fatal: this is an
  // extra, and a user who cannot get it is still fully installed.
  if (results.some((r) => r.client && r.client.id === 'claude-code' && r.ok)) reportClaudePlugin();

  console.log('');

  if (anyFailed) {
    console.log(yellow('  Some apps could not be configured automatically.'));
    console.log(dim('  You can configure them manually using the URL below.'));
    console.log('');
  }
}

// An update: what is connected stays connected and current, nothing else is
// touched, and adding an app is a choice the person makes here, not a default.
async function updateApps() {
  const results = refreshClients();
  console.log('');
  console.log(results.length ? bold('  Your connected AI apps:') : '  No AI apps are connected to Pinako.');
  console.log('');
  for (const { client, status, error } of results) {
    if (status === 'current') {
      console.log(`    ${ok}  ${client.label}`);
    } else if (status === 'nokey') {
      console.log(`    ${yellow('⚠')}  ${client.label}  ${dim('left as it was: the access key could not be read')}`);
    } else if (status === 'unreadable') {
      console.log(`    ${yellow('⚠')}  ${client.label}  ${dim('left as it was: its settings could not be read')}`);
    } else {
      console.log(`    ${err}  ${client.label}  ${c.red}— ${error}${c.reset}`);
    }
  }
  if (results.some(r => r.client.id === 'claude-code' && r.status === 'current')) reportClaudePlugin();
  console.log('');

  const more = detectClients().filter(x => x.found && x.connected === 'no');
  let added = [];
  if (more.length && process.stdin.isTTY) {
    const answer = await ask('  Connect more apps? [y/N]  ');
    console.log('');
    if (/^y(es)?$/i.test(answer.trim())) {
      more.forEach((x, i) => console.log(`    ${String(i + 1).padStart(2)}. ${x.label}${x.note ? dim(`  (${x.note})`) : ''}`));
      console.log('');
      const picked = await ask('  Type the numbers of the apps to connect, or press Enter for none:  ');
      console.log('');
      const numbers = new Set(picked.split(/[\s,]+/).filter(Boolean).map(Number));
      added = more.filter((x, i) => numbers.has(i + 1));
      if (added.length) connectApps(added);
    }
  }

  await showFinalInstructions();
  if (added.length || results.some(r => r.status === 'current')) {
    console.log(dim('  Restart any configured apps to pick up the new settings.'));
    console.log('');
  }
  await finish();
}

function reportClaudePlugin() {
  const plugin = installClaudePlugin();
  if (plugin.kind === 'ok') {
    console.log(`    ${ok}  ${plugin.line}`);
  } else if (plugin.kind === 'failed') {
    console.log('');
    console.log(yellow(`  ⚠  Automatic project context for Claude Code was not set up, because the AI Bridge program at ${SERVICE_PATH} could not be run. Everything else installed normally. Run the installer again after fixing this.`));
  }
  // plugin.kind === 'absent': this build carries no plugin. Say nothing.
}

// Three outcomes, matching the ones the Windows GUI installer reads:
//   'ok'      exit 0 — installed; the binary's own first stdout line says where.
//   'absent'  exit 3 — this build carries no plugin. Nothing to report.
//   'failed'  anything else, including a binary that will not start at all.
function installClaudePlugin() {
  let r = null;
  try {
    r = spawnSync(SERVICE_PATH, ['--install-claude-plugin'], { encoding: 'utf8', timeout: 60000, windowsHide: true });
  } catch (_) {
    return { kind: 'failed' };
  }
  if (!r || r.error) return { kind: 'failed' };
  if (r.status === 0) {
    const line = String(r.stdout || '').split(/\r?\n/).find((l) => l.trim());
    return line ? { kind: 'ok', line: line.trim() } : { kind: 'failed' };
  }
  if (r.status === 3) return { kind: 'absent' };
  return { kind: 'failed' };
}

async function showFinalInstructions() {
  // #67: the manual-configuration URL carries the access token, same as the
  // one written into detected clients. Without it a hand-configured app gets
  // no data, and every tool returns an upgrade message.
  const MCP_URL = buildMcpUrl();
  const copied = copyToClipboard(MCP_URL);

  console.log(`  ${bold(cyan('─────────────────────────────────────────────'))}` );
  console.log(`    MCP Server URL: ${bold(green(MCP_URL))}`);
  if (copied) {
    console.log(dim('    (copied to clipboard)'));
  }
  console.log(`  ${bold(cyan('─────────────────────────────────────────────'))}`);
  console.log(dim('    Treat this URL as a password — it grants access to'));
  console.log(dim('    your Pinako data. Anyone you share it with can read'));
  console.log(dim('    and change your tabs, libraries, and notes.'));
  console.log('');
  console.log(`  For other MCP-capable apps, see:`);
  console.log(`  ${cyan('https://pinako.pro/docs/ai-connect')}`);
  console.log('');
  console.log(`  ${bold('Open Pinako in Chrome first')} — the MCP server starts`);
  console.log(`  automatically when you open the extension.`);
  console.log('');
}

async function finish() {
  rl.close();
  process.stdout.write('  Press any key to exit...');
  // Fallback for environments without raw mode (e.g. some CI)
  try {
    await pressAnyKey();
  } catch {
    await ask('');
  }
  console.log('');
  process.exit(0);
}

// ─── rotate-token (ai-todo #67) ───────────────────────────────────────────────
// Regenerates the access token and rewrites it into every detected client's
// config. Use after the URL has been shared, pasted into a bug report, or
// otherwise exposed. Any client NOT detected here keeps the old URL and is
// refused until it is reconfigured — which is the intended behavior for a
// revocation.
async function rotateTokenCommand() {
  console.log('');
  console.log(bold('  Rotating the Pinako AI Bridge access token'));
  console.log('');

  const fresh = rotateToken();
  if (!fresh) {
    console.log(`  ${err}  Could not write ${TOKEN_PATH}`);
    console.log('');
    process.exit(1);
  }
  console.log(`  ${ok}  New token written`);
  console.log('');

  const found = detectClients().filter(c => c.found);
  if (found.length === 0) {
    console.log(yellow('  No AI apps detected — nothing to reconfigure.'));
  } else {
    console.log(bold('  Updating apps:'));
    console.log('');
    for (const { client, ok: success, error } of configureClients(found)) {
      console.log(success
        ? `    ${ok}  ${client.label}`
        : `    ${err}  ${client.label}  ${c.red}— ${error}${c.reset}`);
    }
  }
  console.log('');
  console.log(dim('  The old token is now invalid. Restart the bridge (reopen your'));
  console.log(dim('  browser) and restart any configured apps.'));
  console.log('');
  process.exit(0);
}

const _cmd = process.argv.slice(2).find(a => !a.startsWith('-'));
const _entry = _cmd === 'rotate-token' ? rotateTokenCommand : main;

_entry().catch(e => {
  console.error(`\n  ${c.red}Fatal error: ${e.message}${c.reset}\n`);
  process.exit(1);
});
