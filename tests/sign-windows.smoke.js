// The build's Windows signing step (setup/sign-windows.js): where it finds its
// tools, what it asks SignTool for, and that a file an installed Bridge would
// refuse fails the build. Nothing is signed here and no tool is run.
import assert from 'node:assert/strict';
import path from 'node:path';
import { findSigningTools, signArgs, signAndCheck, TIMESTAMP_URL } from '../setup/sign-windows.js';

const HOME = path.join('X:', 'home', 'someone');
const KITS = path.join('X:', 'pf86', 'Windows Kits', '10', 'bin');
const LOCAL = path.join('X:', 'local');
const META = path.join(HOME, '.pinako-signing', 'metadata.json');
const DLIB = path.join(LOCAL, 'Microsoft', 'MicrosoftArtifactSigningClientTools', 'Azure.CodeSigning.Dlib.dll');
const tool = (v) => path.join(KITS, v, 'x64', 'signtool.exe');
const env = { 'ProgramFiles(x86)': path.join('X:', 'pf86'), LOCALAPPDATA: LOCAL };
const world = (files, versions) => ({
  env, home: HOME,
  exists: (p) => files.includes(p),
  readdir: (p) => { if (p !== KITS) throw new Error('no such folder'); return versions; },
});

// ── Where the tools are found ───────────────────────────────────────────────
// The newest SDK that has an x64 signtool, by number and not by spelling
// (10.0.9 is older than 10.0.26100), and never a folder that is not a version.
{
  const versions = ['10.0.9.0', '10.0.26100.0', '10.0.17134.0', 'arm64', 'x64'];
  const t = findSigningTools(world([META, DLIB, tool('10.0.9.0'), tool('10.0.26100.0'), tool('10.0.17134.0')], versions));
  assert.deepEqual(t, { signtool: tool('10.0.26100.0'), dlib: DLIB, metadata: META });
  // The newest SDK folder without the tool is passed over.
  assert.equal(findSigningTools(world([META, DLIB, tool('10.0.17134.0')], versions)).signtool, tool('10.0.17134.0'));
}
// An environment variable wins over each default.
{
  const mine = { m: path.join('Y:', 'm.json'), s: path.join('Y:', 'signtool.exe'), d: path.join('Y:', 'dlib.dll') };
  const t = findSigningTools({
    env: { ...env, PINAKO_SIGNING_METADATA: mine.m, PINAKO_SIGNTOOL: mine.s, PINAKO_SIGNING_DLIB: mine.d },
    home: HOME, exists: (p) => Object.values(mine).includes(p), readdir: () => { throw new Error('not asked'); },
  });
  assert.deepEqual(t, { signtool: mine.s, dlib: mine.d, metadata: mine.m });
}
// Everything that is missing is named at once, and the home folder's own path
// is not printed (a build log can end up anywhere).
assert.throws(() => findSigningTools(world([], [])), (e) => {
  assert.match(e.message, /settings file/); assert.match(e.message, /signtool\.exe/); assert.match(e.message, /Dlib\.dll/);
  assert.ok(!e.message.includes(HOME), 'the home path stays out of the message');
  return true;
});
assert.throws(() => findSigningTools(world([DLIB, tool('10.0.26100.0')], ['10.0.26100.0'])), /settings file/);

// ── What SignTool is asked for ──────────────────────────────────────────────
{
  const args = signArgs({ dlib: 'D.dll', metadata: 'M.json' }, 'the file.exe');
  assert.deepEqual(args, ['sign', '/fd', 'SHA256', '/tr', TIMESTAMP_URL, '/td', 'SHA256', '/dlib', 'D.dll', '/dmdf', 'M.json', 'the file.exe']);
  // The timestamp is what keeps a signature valid after the three-day certificate.
  assert.match(TIMESTAMP_URL, /^http:\/\/timestamp\.acs\.microsoft\.com/);
}

// ── Signed, then held to the Bridge's own check ─────────────────────────────
const tools = { signtool: 'signtool.exe', dlib: 'D.dll', metadata: 'M.json' };
const signers = [{ eku: '1.3.6.1.4.1.311.97.1.2.3.4', rootThumbprint: 'AB' }];
{
  const calls = [];
  const asked = [];
  await signAndCheck('a.exe', signers, tools, {
    run: (file, args) => { calls.push([file, args]); },
    check: async (file, s, o) => { asked.push([file, s, o]); return { ok: true }; },
    pause: () => {},
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'signtool.exe');
  assert.equal(calls[0][1][calls[0][1].length - 1], 'a.exe');
  // The check is the one an installed Bridge runs, with the signers this build trusts.
  // and with a timestamp, without which the signature ends in three days.
  assert.deepEqual(asked, [['a.exe', signers, { requireTimestamp: true }]]);
}
// One more try after a pause, then the build fails with what SignTool said.
{
  let n = 0; let paused = 0;
  await signAndCheck('a.exe', signers, tools, {
    run: () => { if (++n === 1) throw Object.assign(new Error('exit 1'), { stderr: 'the timestamp server did not answer' }); },
    check: async () => ({ ok: true }), pause: () => { paused++; },
  });
  assert.equal(n, 2); assert.equal(paused, 1);
  let checked = false;
  await assert.rejects(signAndCheck('a.exe', signers, tools, {
    run: () => { throw Object.assign(new Error('exit 1'), { stderr: 'no sign-in was found' }); },
    check: async () => { checked = true; return { ok: true }; }, pause: () => {},
  }), /could not sign a\.exe: no sign-in was found/);
  assert.equal(checked, false, 'a file that was not signed is not asked about');
}
// SignTool said yes, but an installed Bridge would refuse the file (another
// identity, or none): the build fails. Also when the check gives no answer.
for (const verdict of [{ ok: false, code: 'CODE_SIGNER_WRONG', message: 'not by Pinako' }, { ok: false, code: 'CODE_SIGNATURE_BAD', message: 'NotSigned' }, null, undefined, {}, { ok: 'yes' }]) {
  await assert.rejects(signAndCheck('a.exe', signers, tools, { run: () => {}, check: async () => verdict, pause: () => {} }), /an installed Bridge would refuse it/);
}
// Nothing to hold the result to: refused before anything is signed.
{
  let ran = false;
  for (const none of [[], null, undefined]) {
    await assert.rejects(signAndCheck('a.exe', none, tools, { run: () => { ran = true; }, check: async () => ({ ok: true }), pause: () => {} }), /trusts no Windows signer/);
  }
  assert.equal(ran, false);
}

console.log('sign-windows.smoke.js: ok');
