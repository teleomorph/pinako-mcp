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
// was refused there as CODE_SIGNER_WRONG). The chain must also be SOUND: the
// carried certificates only help find the path, so the root counts only when the
// chain has no fault but these, which are allowed:
//  - the signing certificate's three-day life has ended (NotTimeValid and kin):
//    the timestamp keeps the signature good, and Windows' Valid already says so;
//  - revocation could not be checked (no network): Windows' own Valid stands.
// A certificate Microsoft REVOKED is a fault, so a revoked signing identity is
// refused even though Get-AuthenticodeSignature may still call it Valid (review
// round of 2026-12-14). So is a root the computer does not trust, a broken
// signature in the chain, or a chain that does not reach a root.
const SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '$s = Get-AuthenticodeSignature -LiteralPath $env:PINAKO_UPDATE_SIG_FILE',
  '$c = $s.SignerCertificate',
  "$ekus = @(); $root = ''; $faultNames = @()",
  'if ($c) {',
  '  $ekus = @($c.EnhancedKeyUsageList | ForEach-Object { $_.ObjectId })',
  '  $chain = New-Object System.Security.Cryptography.X509Certificates.X509Chain',
  "  $chain.ChainPolicy.RevocationMode = 'Online'",
  "  $chain.ChainPolicy.RevocationFlag = 'ExcludeRoot'",
  // Short: a network that drops Microsoft's certificate traffic must not run the
  // whole check past readWindowsSignature's own time limit (three lookups).
  '  $chain.ChainPolicy.UrlRetrievalTimeout = [TimeSpan]::FromSeconds(5)',
  '  $carried = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2Collection',
  '  try { $carried.Import($env:PINAKO_UPDATE_SIG_FILE) } catch { }',
  '  [void]$chain.ChainPolicy.ExtraStore.AddRange($carried)',
  '  [void]$chain.Build($c)',
  "  $allowed = @('NoError', 'NotTimeValid', 'NotTimeNested', 'CtlNotTimeValid', 'RevocationStatusUnknown', 'OfflineRevocation')",
  '  $faults = @($chain.ChainStatus | Where-Object { $allowed -notcontains [string]$_.Status })',
  '  $faultNames = @($faults | ForEach-Object { [string]$_.Status })',
  '  if ($faults.Count -eq 0 -and $chain.ChainElements.Count -gt 0) { $root = $chain.ChainElements[$chain.ChainElements.Count - 1].Certificate.Thumbprint }',
  '}',
  "@{ status = [string]$s.Status; ekus = $ekus; root = [string]$root; faults = $faultNames; timestamped = [bool]$s.TimeStamperCertificate } | ConvertTo-Json -Compress",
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
        const faults = Array.isArray(o.faults) ? o.faults.filter((e) => typeof e === 'string') : (typeof o.faults === 'string' ? [o.faults] : []);
        resolve({ status: o.status, ekus, root: typeof o.root === 'string' ? o.root : '', faults, timestamped: o.timestamped === true });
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
  if ((found.faults || []).includes('Revoked')) return { ok: false, code: 'CODE_SIGNATURE_REVOKED', message: 'The certificate the download was signed with has been withdrawn.' };
  if (!signerMatches(found, signers)) return { ok: false, code: 'CODE_SIGNER_WRONG', message: 'The download is signed, but not by Pinako.' };
  if (opts && opts.requireTimestamp === true && found.timestamped !== true) {
    return { ok: false, code: 'CODE_SIGNATURE_NOT_TIMESTAMPED', message: 'The file is signed but carries no timestamp, so its signature ends with the three-day certificate.' };
  }
  return { ok: true };
}
