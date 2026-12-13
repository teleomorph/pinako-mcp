/**
 * setup/sign-windows.js
 *
 * Windows code signing for a build (Azure Artifact Signing, through SignTool
 * and its plug-in). setup/build.js signs the service program right after it
 * is made, so the installers embed the signed file and the self-update
 * downloads the same one, and then signs each installer.
 *
 * WHY A BUILD MUST BE SIGNED. An installed Bridge whose update/trust.js lists
 * `windowsSigners` refuses a download that does not carry that signing
 * identity (update/authenticode.js). So once the list is filled in, an
 * unsigned Windows build must never be released: every Bridge would refuse it.
 * After signing, the file is put through the Bridge's OWN check, with the
 * signers the build trusts, and must carry a timestamp: a build that an
 * installed Bridge would refuse, today or in three days when the signing
 * certificate has run out, fails here and not on people's computers.
 *
 * NOTHING ABOUT THE SIGNING ACCOUNT IS IN THIS REPO (it is public). The
 * plug-in reads the account, the profile and the region from a small file
 * that lives outside every repo, and finds the sign-in that `az login` left.
 * Where things are found, each with an environment variable that wins:
 *   PINAKO_SIGNING_METADATA  the plug-in's settings file
 *                            default: <home>/.pinako-signing/metadata.json
 *   PINAKO_SIGNTOOL          signtool.exe
 *                            default: the newest x64 one in the Windows SDK
 *   PINAKO_SIGNING_DLIB      Azure.CodeSigning.Dlib.dll
 *                            default: the Artifact Signing client tools in
 *                            %LOCALAPPDATA%\Microsoft
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { checkWindowsSignature } from '../update/authenticode.js';

// The certificates live three days: only the timestamp keeps a signature
// valid after that. It is not optional.
export const TIMESTAMP_URL = 'http://timestamp.acs.microsoft.com';

const versionKey = (name) => name.split('.').map((n) => Number(n) || 0);
const newerFirst = (a, b) => {
  const x = versionKey(a), y = versionKey(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if ((x[i] || 0) !== (y[i] || 0)) return (y[i] || 0) - (x[i] || 0);
  }
  return 0;
};

/**
 * { signtool, dlib, metadata }: three files that exist. Throws, naming every
 * one that is missing and the variable that points at it.
 */
export function findSigningTools({ env = process.env, home = os.homedir(), exists = fs.existsSync, readdir = fs.readdirSync } = {}) {
  const missing = [];

  const metadata = env.PINAKO_SIGNING_METADATA || path.join(home, '.pinako-signing', 'metadata.json');
  if (!exists(metadata)) missing.push(`the signing settings file (${env.PINAKO_SIGNING_METADATA ? metadata : '<home>/.pinako-signing/metadata.json'}; set PINAKO_SIGNING_METADATA)`);

  let signtool = env.PINAKO_SIGNTOOL || '';
  if (!signtool) {
    const kits = path.join(env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Windows Kits', '10', 'bin');
    let versions = [];
    try { versions = readdir(kits).filter((n) => /^\d+(\.\d+)+$/.test(n)).sort(newerFirst); } catch (_) {}
    for (const v of versions) {
      const p = path.join(kits, v, 'x64', 'signtool.exe');
      if (exists(p)) { signtool = p; break; }
    }
  }
  if (!signtool || !exists(signtool)) missing.push('signtool.exe (the Windows SDK; set PINAKO_SIGNTOOL)');

  const dlib = env.PINAKO_SIGNING_DLIB
    || path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'Microsoft', 'MicrosoftArtifactSigningClientTools', 'Azure.CodeSigning.Dlib.dll');
  if (!exists(dlib)) missing.push('Azure.CodeSigning.Dlib.dll (winget install -e --id Microsoft.Azure.ArtifactSigningClientTools; set PINAKO_SIGNING_DLIB)');

  if (missing.length) throw new Error(`Cannot sign: not found: ${missing.join('; ')}.`);
  return { signtool, dlib, metadata };
}

/** SignTool's arguments for one file. No shell: each is passed as it is. */
export function signArgs(tools, file) {
  return ['sign', '/fd', 'SHA256', '/tr', TIMESTAMP_URL, '/td', 'SHA256', '/dlib', tools.dlib, '/dmdf', tools.metadata, file];
}

const pauseSync = (ms) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch (_) {} };

/**
 * Sign `file` in place, then hold it to the Bridge's own check against
 * `signers` (the `windowsSigners` the build trusts). Throws when it is not
 * signed, or is signed but not as one of them. One more try after a pause: the
 * signing service and the timestamp server are network calls.
 *
 * Test seams: run (execFileSync), check (checkWindowsSignature), pause.
 */
export async function signAndCheck(file, signers, tools, { run = execFileSync, check = checkWindowsSignature, pause = pauseSync, retryAfterMs = 10_000 } = {}) {
  if (!Array.isArray(signers) || signers.length === 0) throw new Error('Cannot sign: this build trusts no Windows signer to hold the result to.');
  const args = signArgs(tools, file);
  for (let attempt = 1; ; attempt++) {
    try {
      run(tools.signtool, args, { stdio: 'pipe', windowsHide: true, timeout: 5 * 60_000 });
      break;
    } catch (e) {
      const said = [e && e.stdout, e && e.stderr].map((b) => String(b || '').trim()).filter(Boolean).join('\n');
      if (attempt >= 2) throw new Error(`SignTool could not sign ${path.basename(file)}: ${said || (e && e.message) || e}`);
      pause(retryAfterMs);
    }
  }
  const verdict = await check(file, signers, { requireTimestamp: true });
  if (!verdict || verdict.ok !== true) {
    throw new Error(`${path.basename(file)} was signed, but an installed Bridge would refuse it (${(verdict && verdict.code) || 'no answer'}): `
      + `${(verdict && verdict.message) || 'Windows could not be asked.'} If the signing profile was made again, its identity number changed: `
      + 'update/trust.js must list the new one, in a release of its own, before anything is signed with it.');
  }
}
