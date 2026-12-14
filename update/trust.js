/**
 * update/trust.js
 *
 * What this Bridge trusts when it updates itself. Everything an attacker would
 * want to change is here, compiled into the program, and none of it can be set
 * from a file, a setting or the environment in a released build.
 *
 *   product, line  Which lists this Bridge will read. LINE IS THE RELEASE LINE:
 *                  this is the 1.x Bridge, and it only ever takes 1.x builds.
 *                  The 2.0 Bridge carries line 2 and its own list address.
 *   keys           The public halves of the signing keys. A list signed by any
 *                  one of them is believed. Two are built in so that losing
 *                  one private key does not strand every installed Bridge: the
 *                  second is a spare that is kept somewhere else.
 *                  EMPTY = THE UPDATER IS OFF. A Bridge with no keys never
 *                  checks and never downloads; the notice in Pinako sends
 *                  people to the downloads page as before.
 *   manifestUrls   Where the signed list is read from, tried in order.
 *   assetPrefix    Every download address in a list must start with this.
 *   hosts          The only hosts the updater talks to, redirects included.
 *   windowsSigners The code-signing identity a Windows build must carry
 *                  (docs/bridge-auto-update.md in the extension repo, "Turning
 *                  on Windows signing"): { eku, rootThumbprint }, both must
 *                  match (update/authenticode.js says why those two). EMPTY =
 *                  that extra check is off and the signed list is the only gate.
 *                  FILLED IN = EVERY WINDOWS RELEASE MUST BE SIGNED with that
 *                  identity, or every installed Bridge refuses it; the build
 *                  (setup/build.js) and the release tool (setup/update-release.js
 *                  sign) both hold a build to it. A signing profile that is made
 *                  again gets a new number: release a Bridge that lists BOTH the
 *                  old and the new one before anything is signed with the new.
 *
 * A TEST BUILD (setup/build.js --test-trust <file>) replaces this whole object
 * and says so in --diag ("update-trust: TEST"). Never publish one.
 */
export const PRODUCTION_TRUST = Object.freeze({
  product: 'pinako-ai-bridge',
  line: 1,
  keys: Object.freeze([
    // Made by `node setup/update-release.js keygen` on 2026-12-14. p1 signs
    // the lists; b1 is the spare, kept off this computer.
    Object.freeze({ id: 'p1', x: 'rC55xAwA9saFSDJDc3gJLwKhzD8nqH3CPYVwJ6BAP3Y' }),
    Object.freeze({ id: 'b1', x: '4CRFA3f-BbtxMq_LSvFZzQ2FWlqCGDygjX3-ZUZqHgo' }),
  ]),
  manifestUrls: Object.freeze([
    'https://raw.githubusercontent.com/teleomorph/pinako-mcp/main/updates/bridge-1.json',
    'https://pinako.pro/bridge-update/1.json',
  ]),
  assetPrefix: 'https://github.com/teleomorph/pinako-mcp/releases/download/',
  hosts: Object.freeze(['github.com', 'raw.githubusercontent.com', 'pinako.pro']),
  hostSuffixes: Object.freeze(['.githubusercontent.com']),
  windowsSigners: Object.freeze([
    // Pinako's Azure Artifact Signing profile (Public Trust), and the Microsoft
    // root its certificates chain to ("Microsoft Identity Verification Root
    // Certificate Authority 2020"). Both are in every signed build's own
    // certificate; neither is a secret.
    Object.freeze({
      eku: '1.3.6.1.4.1.311.97.687968708.584445298.364708615.288458525',
      rootThumbprint: 'F40042E2E5F7E8EF8189FED15519AECE42C3BFA2',
    }),
  ]),
  test: false,
});

/**
 * The line a build's --diag prints about what it trusts. The self-update and
 * the release tool both read it from a build before they let it in or sign it:
 * a released Bridge and a test build never replace each other.
 */
export function trustLineOf(trust) {
  return `update-trust: ${trust && trust.test === true ? 'TEST' : `production (line ${trust.line})`}`;
}

/** `${platform}-${arch}` as the lists name it: win32-x64, linux-x64, darwin-arm64. */
export function platformKey(platform = process.platform, arch = process.arch) {
  return `${platform}-${arch}`;
}

/**
 * A trust object read from a test file or a test build. Only the fields a test
 * needs; anything missing or of the wrong kind makes the whole thing unusable
 * (null), so a half-written test file can never loosen a real check.
 */
export function readTestTrust(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const strings = (a) => Array.isArray(a) && a.every((s) => typeof s === 'string' && s);
  const keysOk = Array.isArray(raw.keys) && raw.keys.length > 0
    && raw.keys.every((k) => k && typeof k.id === 'string' && typeof k.x === 'string');
  if (!keysOk || !strings(raw.manifestUrls) || raw.manifestUrls.length === 0 || typeof raw.assetPrefix !== 'string') return null;
  return Object.freeze({
    product: typeof raw.product === 'string' ? raw.product : PRODUCTION_TRUST.product,
    line: Number.isInteger(raw.line) ? raw.line : PRODUCTION_TRUST.line,
    keys: Object.freeze(raw.keys.map((k) => Object.freeze({ id: k.id, x: k.x }))),
    manifestUrls: Object.freeze([...raw.manifestUrls]),
    assetPrefix: raw.assetPrefix,
    hosts: Object.freeze(strings(raw.hosts) ? [...raw.hosts] : []),
    hostSuffixes: Object.freeze(strings(raw.hostSuffixes) ? [...raw.hostSuffixes] : []),
    windowsSigners: Object.freeze(Array.isArray(raw.windowsSigners) ? [...raw.windowsSigners] : []),
    // Shorter waits, for tests.
    timings: (raw.timings && typeof raw.timings === 'object') ? Object.freeze({ ...raw.timings }) : null,
    // Only a run from source reads these two (host.js): where the "program" to
    // replace is (a temp file, never the real node), and whether to skip the
    // start-it-once check, since that temp file is not a program. A packaged
    // build, test or not, replaces itself and always runs the check.
    targetPath: typeof raw.targetPath === 'string' ? raw.targetPath : '',
    skipSelfTest: raw.skipSelfTest === true,
    test: true,
  });
}
