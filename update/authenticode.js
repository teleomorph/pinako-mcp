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
//
// The chain that names the root: built with the certificates the signature
// carries (the file holds the whole chain), so a computer that cannot reach
// Microsoft's certificate servers still finds the intermediate one (seen in a
// Windows Sandbox with no network, 2026-12-14: before this, every signed update
// was refused there as CODE_SIGNER_WRONG). The chain must also be TRUSTED: the
// carried certificates only help find the path, and a root the computer does not
// trust ends it with no root at all. Two things are left to Windows' own verdict
// ($s.Status): revocation (no network may mean no answer) and the signing
// certificate's three-day life (the timestamp is what keeps it good).
const SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '$s = Get-AuthenticodeSignature -LiteralPath $env:PINAKO_UPDATE_SIG_FILE',
  '$c = $s.SignerCertificate',
  "$ekus = @(); $root = ''",
  'if ($c) {',
  '  $ekus = @($c.EnhancedKeyUsageList | ForEach-Object { $_.ObjectId })',
  '  $chain = New-Object System.Security.Cryptography.X509Certificates.X509Chain',
  "  $chain.ChainPolicy.RevocationMode = 'NoCheck'",
  "  $chain.ChainPolicy.VerificationFlags = 'IgnoreNotTimeValid, IgnoreCtlNotTimeValid, IgnoreNotTimeNested'",
  '  $carried = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2Collection',
  '  try { $carried.Import($env:PINAKO_UPDATE_SIG_FILE) } catch { }',
  '  [void]$chain.ChainPolicy.ExtraStore.AddRange($carried)',
  '  if ($chain.Build($c) -and $chain.ChainElements.Count -gt 0) { $root = $chain.ChainElements[$chain.ChainElements.Count - 1].Certificate.Thumbprint }',
  '}',
  "@{ status = [string]$s.Status; ekus = $ekus; root = [string]$root; timestamped = [bool]$s.TimeStamperCertificate } | ConvertTo-Json -Compress",
].join('; ');

// The full path, never the bare name: Windows looks for a bare program name in
// the current folder before anywhere else.
export function powershellPath() {
  const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  return path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

/** What Windows says about the file: { status, ekus: [], root, timestamped } or null. */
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
        resolve({ status: o.status, ekus, root: typeof o.root === 'string' ? o.root : '', timestamped: o.timestamped === true });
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

/**
 * { ok: true } or { ok: false, code, message }.
 *
 * opts.requireTimestamp: THE RELEASE SIDE asks for it (setup/sign-windows.js,
 * setup/update-release.js). The signing certificates live three days; without
 * a timestamp a signature is Valid today and stops being so when they run out,
 * so a build signed without one would pass every check at release and be
 * refused by every installed Bridge three days later. An installed Bridge does
 * not ask for it: what Windows calls Valid at that moment is what it goes by.
 */
export async function checkWindowsSignature(file, signers, opts) {
  const found = await readWindowsSignature(file, opts);
  if (!found) return { ok: false, code: 'SIGNATURE_UNREADABLE', message: 'Windows could not check who signed the download.' };
  if (found.status !== 'Valid') return { ok: false, code: 'CODE_SIGNATURE_BAD', message: `The download is not properly signed (${found.status}).` };
  if (!signerMatches(found, signers)) return { ok: false, code: 'CODE_SIGNER_WRONG', message: 'The download is signed, but not by Pinako.' };
  if (opts && opts.requireTimestamp === true && found.timestamped !== true) {
    return { ok: false, code: 'CODE_SIGNATURE_NOT_TIMESTAMPED', message: 'The file is signed but carries no timestamp, so its signature ends with the three-day certificate.' };
  }
  return { ok: true };
}
