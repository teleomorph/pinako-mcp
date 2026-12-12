/**
 * update/authenticode.js
 *
 * The second gate, for Windows, once releases are code-signed: is this
 * downloaded program signed by Pinako's own signing identity? It is OFF while
 * `windowsSigners` in update/trust.js is empty, and then the signed release
 * list (update/manifest.js) is the only gate.
 *
 * Why it asks for more than "the signature is valid": Windows answers Valid for
 * a program signed by ANY trusted publisher, so a valid signature alone says
 * nothing about whose program it is. And the signing service (Azure Artifact
 * Signing) issues a new certificate every day, so the certificate's own
 * fingerprint is useless as a pin. What stays the same is the identity number
 * the service writes into every certificate it issues for one signing profile
 * (an "EKU" starting 1.3.6.1.4.1.311.97.), together with the Microsoft root it
 * chains to. A signer in trust.js is { eku, rootThumbprint }: both must match.
 *
 * It fails closed: Windows cannot be asked, the answer cannot be read, the
 * status is not Valid, or no signer matches: the download is refused.
 */

import { execFile } from 'node:child_process';
import path from 'node:path';

// The file's path travels in the environment, never in the command text.
const SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '$s = Get-AuthenticodeSignature -LiteralPath $env:PINAKO_UPDATE_SIG_FILE',
  '$c = $s.SignerCertificate',
  "$ekus = @(); $root = ''",
  'if ($c) {',
  '  $ekus = @($c.EnhancedKeyUsageList | ForEach-Object { $_.ObjectId })',
  '  $chain = New-Object System.Security.Cryptography.X509Certificates.X509Chain',
  '  [void]$chain.Build($c)',
  '  if ($chain.ChainElements.Count -gt 0) { $root = $chain.ChainElements[$chain.ChainElements.Count - 1].Certificate.Thumbprint }',
  '}',
  "@{ status = [string]$s.Status; ekus = $ekus; root = [string]$root } | ConvertTo-Json -Compress",
].join('; ');

function powershellPath() {
  const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  return path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

/** What Windows says about the file: { status, ekus: [], root } or null. */
export function readWindowsSignature(file, { timeoutMs = 60_000, run = execFile } = {}) {
  return new Promise((resolve) => {
    run(powershellPath(), ['-NoProfile', '-NonInteractive', '-Command', SCRIPT], {
      timeout: timeoutMs, windowsHide: true, encoding: 'utf8', maxBuffer: 256 * 1024,
      env: { ...process.env, PINAKO_UPDATE_SIG_FILE: file },
    }, (err, stdout) => {
      if (err) return resolve(null);
      try {
        const o = JSON.parse(String(stdout).trim());
        if (!o || typeof o.status !== 'string') return resolve(null);
        const ekus = Array.isArray(o.ekus) ? o.ekus.filter((e) => typeof e === 'string') : (typeof o.ekus === 'string' ? [o.ekus] : []);
        resolve({ status: o.status, ekus, root: typeof o.root === 'string' ? o.root : '' });
      } catch (_) { resolve(null); }
    });
  });
}

/** The rule alone (exported for the tests). */
export function signerMatches(found, signers) {
  if (!found || found.status !== 'Valid') return false;
  const root = String(found.root || '').toUpperCase();
  return (signers || []).some((s) => s && typeof s.eku === 'string' && typeof s.rootThumbprint === 'string'
    && s.eku && s.rootThumbprint
    && found.ekus.includes(s.eku)
    && root === s.rootThumbprint.toUpperCase());
}

/** { ok: true } or { ok: false, code, message }. */
export async function checkWindowsSignature(file, signers, opts) {
  const found = await readWindowsSignature(file, opts);
  if (!found) return { ok: false, code: 'SIGNATURE_UNREADABLE', message: 'Windows could not check who signed the download.' };
  if (found.status !== 'Valid') return { ok: false, code: 'CODE_SIGNATURE_BAD', message: `The download is not properly signed (${found.status}).` };
  if (!signerMatches(found, signers)) return { ok: false, code: 'CODE_SIGNER_WRONG', message: 'The download is signed, but not by Pinako.' };
  return { ok: true };
}
