// Only distributions we actually ship have a CLI step. The service matrix
// stays independent (e.g. Mac services are useful for local testing).
export const serviceNames = {
  'node24-win-x64': 'pinako-mcp-service.exe',
  'node24-macos-x64': 'pinako-mcp-service-mac-x64',
  'node24-macos-arm64': 'pinako-mcp-service-mac-arm64',
  'node24-linux-x64': 'pinako-mcp-service-linux-x64',
  'node24-linux-arm64': 'pinako-mcp-service-linux-arm64',
};
export const cliNames = {
  'node24-linux-x64': 'pinako-ai-bridge-cli-linux-x64',
  'node24-linux-arm64': 'pinako-ai-bridge-cli-linux-arm64',
};

export function selectTargets(args, native) {
  const all = Object.keys(serviceNames);
  const i = args.indexOf('--target');
  const targets = i >= 0 ? [args[i + 1]] : args.includes('--all') ? all
    : [args.includes('--native-target') ? native : 'node24-win-x64'];
  if (!targets.every(t => all.includes(t))) throw Error('--target takes one of: ' + all.join(', '));
  return targets;
}

export async function runBuildTargets(args, native, { service, cli, gui, skip = () => {} }) {
  const targets = selectTargets(args, native);
  const test = args.includes('--test-trust');
  for (const target of targets) await service(target);
  if (test) return skip('test trust builds services only');
  for (const target of targets) {
    if (!cliNames[target]) skip('no published CLI for ' + target);
    else if (args.includes('--no-cli')) skip('--no-cli for ' + target);
    else await cli(target);
  }
  if (args.includes('--no-tauri')) skip('--no-tauri');
  else if (!targets.includes(native)) skip('no service for the native GUI (' + native + ')');
  else await gui(native);
}

export function obsoleteInstallers(existing) {
  return existing.filter(name => /^pinako-ai-bridge-cli-(?:win|mac)-/.test(name));
}

export function installerUploads(made) {
  const published = new Set(['pinako-ai-bridge-setup.exe', ...Object.values(cliNames)]);
  return made.filter(name => published.has(name));
}
