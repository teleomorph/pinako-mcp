import assert from 'node:assert/strict';
import { runBuildTargets, obsoleteInstallers, installerUploads, cliNames } from '../setup/build-targets.js';

const platforms = ['win-x64', 'macos-x64', 'macos-arm64', 'linux-x64', 'linux-arm64'];
const all = platforms.map(p => 'node24-' + p);
const win = all[0];
const linux = all.slice(3);

async function record(args, native = win) {
  const calls = [];
  const runner = Object.fromEntries(['service', 'cli', 'gui'].map(role =>
    [role, async target => calls.push([role, target])]));
  await runBuildTargets(args, native, runner);
  return calls;
}
const expect = (services, cli, gui) => [
  ...services.map(t => ['service', t]), ...cli.map(t => ['cli', t]), ...(gui ? [['gui', gui]] : []),
];
assert.deepEqual(await record([]), expect([win], [], win));
assert.deepEqual(await record(['--all']), expect(all, linux, win));
assert.deepEqual(await record(['--all', '--no-cli']), expect(all, [], win));
assert.deepEqual(await record(['--all', '--no-tauri']), expect(all, linux));
assert.deepEqual(await record(['--all', '--test-trust', 'fixture']), expect(all, []));
for (const native of all) {
  assert.deepEqual(await record(['--native-target'], native), expect([native], linux.filter(t => t === native), native));
  for (const target of all) {
    assert.deepEqual(await record(['--target', target], native), expect([target], linux.filter(t => t === target), native === target && target));
  }
}
await assert.rejects(record(['--target', 'node24-linux-x86']));
const old = ['win-x64.exe', 'mac-x64', 'mac-arm64'].map(s => 'pinako-ai-bridge-cli-' + s);
const published = ['pinako-ai-bridge-setup.exe', ...Object.values(cliNames)];
const seeded = [...old, ...published, 'pinako-mcp-service.exe'];
assert.deepEqual(obsoleteInstallers(seeded), old);
assert.deepEqual(installerUploads(seeded), published);
assert.deepEqual(installerUploads(old), []);
console.log('installer-build: default, all, skips, test trust, native and 25 OS/CPU pairs passed');

const { windowsBuildPaths } = await import('../setup/windows-build-paths.js');
const root = 'D:\\build with spaces\\bridge';
const home = 'D:\\test home';
const config = windowsBuildPaths(root, { CARGO_HOME: 'D:\\rust cache', RUSTFLAGS: '-C debuginfo=0' }, home);
const flags = config.env.CARGO_ENCODED_RUSTFLAGS.split('\x1f');
assert.deepEqual(flags.slice(0, 2), ['-C', 'debuginfo=0']);
assert(flags.includes('--remap-path-prefix=' + root + '=bridge'));
assert(flags.includes('--remap-path-prefix=D:\\rust cache=cargo'));
for (const p of [home, root, 'D:/rust cache/registry/src', 'D:\\rust cache\\registry\\src']) {
  for (const encoding of ['utf8', 'utf16le']) assert.throws(() => config.check(Buffer.from(p, encoding)), /local build path/);
}
config.check(Buffer.from('cargo/registry/src'));
const encoded = windowsBuildPaths(root, { CARGO_ENCODED_RUSTFLAGS: '-C\x1flink-arg=example value' }, home);
assert(encoded.env.CARGO_ENCODED_RUSTFLAGS.startsWith('-C\x1flink-arg=example value\x1f'));
console.log('installer-build: Rust paths remapped, inherited flags and spaces preserved');
