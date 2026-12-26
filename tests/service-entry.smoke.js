// Instrument the entry at its real CommonJS boundary. A mistaken host load
// must be visible even if it would immediately exit in this environment.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import vm from 'node:vm';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
const entry = fileURLToPath(new URL('../service-entry.cjs', import.meta.url));
const source = fs.readFileSync(entry, 'utf8');
function dispatch(args, { enabled, platform = 'linux', packaged = true, privateCopy = true } = {}) {
  const calls = [];
  const proc = { argv: ['node', 'host.cjs', ...args], pkg: packaged, platform,
    stderr: { write() {} }, stdout: { write() {} } };
  vm.runInNewContext(source, { process: proc, __dirname: '/snapshot/service',
    __PINAKO_LINUX_SETUP__: enabled,
    require(name) {
      if (name === './setup/setup-copy.cjs') return () => privateCopy;
      calls.push(name);
      if (name === './setup/main.js') return { runSetup: () => calls.push('setup') };
      if (name !== './host.js') throw Error(name);
    } });
  return [calls, proc.exitCode];
}
const enabled = { enabled: true };
for (const opts of [{}, { enabled: false }, { ...enabled, packaged: false }, { ...enabled, privateCopy: false },
  { ...enabled, platform: 'win32' }, { ...enabled, platform: 'darwin' }])
  assert.deepEqual(dispatch(['--setup'], opts), [[], 1]);
assert.deepEqual(dispatch(['--setup', 'rotate-token'], enabled), [['./setup/main.js', 'setup'], undefined]);
for (const arg of [[], ['chrome-extension://id/'], ['--diag'], ['--rotate-token'], ['--stdio-mcp'],
  ['--install-claude-plugin'], ['chrome-extension://id/', '--setup'], ['--setup-other']])
  assert.deepEqual(dispatch(arg, enabled), [['./host.js'], undefined]);
const src = spawnSync(process.execPath, [entry, '--setup'], { encoding: 'utf8', timeout: 5000,
  env: { ...process.env, __PINAKO_LINUX_SETUP__: 'true' } });
assert.equal(src.status, 1);
assert.match(src.stderr, /requires the Linux installer/);
for (const value of ['false', 'true']) {
  const out = buildSync({ entryPoints: [entry], platform: 'node', format: 'cjs', bundle: true, minify: true,
    define: { __PINAKO_LINUX_SETUP__: value }, write: false });
  assert.equal(out.outputFiles[0].text.includes('Installing Pinako MCP service'), value === 'true');
}
console.log('service-entry: host, private Linux role, source and disabled bundles passed');
