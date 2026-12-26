// Rust embeds source locations even when debug symbols are stripped. Give
// Cargo separate arguments for paths with spaces, without changing the parent
// environment or replacing flags already supplied by the build machine.
import os from 'node:os';
import { win32 as path } from 'node:path';

export function windowsBuildPaths(root, env = process.env, home = os.homedir()) {
  const roots = [
    [home, 'home'],
    [root, 'bridge'],
    [env.CARGO_HOME || path.join(home, '.cargo'), 'cargo'],
    [env.RUSTUP_HOME || path.join(home, '.rustup'), 'rustup'],
  ];
  const prefixes = new Map();
  for (const [dir, label] of roots) {
    const full = path.resolve(root, 'installer', dir);
    prefixes.set(full, label);
    prefixes.set(full.replaceAll('\\', '/'), label);
  }
  const existing = env.CARGO_ENCODED_RUSTFLAGS ?? (env.RUSTFLAGS || '').split(' ').filter(Boolean).join('\x1f');
  const flags = [...prefixes].map(([dir, label]) => '--remap-path-prefix=' + dir + '=' + label);
  return {
    env: { ...env, CARGO_ENCODED_RUSTFLAGS: [existing, ...flags].filter(Boolean).join('\x1f') },
    check(bytes) {
      for (const dir of prefixes.keys()) {
        if (bytes.includes(dir) || bytes.includes(Buffer.from(dir, 'utf16le'))) {
          throw Error('The Windows installer includes a local build path');
        }
      }
    },
  };
}
