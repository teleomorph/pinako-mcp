// Full, offline Linux acceptance test. Run only as an unprivileged account in
// an isolated Linux machine (with no access to personal settings or services).
// node tests/packaged-linux-setup.mjs <matching wrapper> <matching service>
// Requires Node 24, Python 3, POSIX utilities, loopback, and executable /tmp.
// No source installer is imported; no output containing an access key is shown.
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

const check = (condition, message) => { if (!condition) throw new Error(message); };
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const mkdir = dir => fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
const exists = p => fs.existsSync(p);
const readJson = p => JSON.parse(fs.readFileSync(p, 'utf8'));
const writeJson = (p, obj) => { mkdir(path.dirname(p)); fs.writeFileSync(p, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 }); };
const tempPattern = /^\.pinako-setup-\d+-[A-Za-z0-9]{10}$/;
const tmpNames = profile => exists(profile.pinako) ? fs.readdirSync(profile.pinako).filter(n => tempPattern.test(n)) : [];
const children = new Set();
let scratch, separateTmp, stage = 'preflight', passed = 0;

function pass(label) { passed++; console.log(`PASS ${label}`); }
function writeProgram(file, content) { fs.writeFileSync(file, content, { mode: 0o700, flag: 'wx' }); return file; }
async function until(predicate, description, timeout = 20000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await predicate()) return;
    await sleep(40);
  }
  throw new Error('Timed out waiting for ' + description);
}
async function getPort() {
  const socket = net.createServer();
  await new Promise((resolve, reject) => {
    socket.on('error', reject);
    socket.listen(0, '127.0.0.1', resolve);
  });
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  check(port !== 37421, 'Refusing to use the production port');
  return port;
}

// Use a new environment, not an inherited one with real client/WSL overrides,
// credentials, display sockets, proxies, or test-trust settings. Only commands
// required by the wrapper and installer are on PATH. The client stubs force
// the file-writing fallback and the clipboard stubs swallow their input.
function makeBin() {
  const bin = path.join(scratch, 'safe bin');
  mkdir(bin);
  for (const tool of ['sh', 'bash', 'dirname', 'basename', 'cat', 'rm', 'find', 'wc', 'tail', 'head', 'gzip',
    'mkdir', 'chmod', 'mktemp', 'stat', 'ps', 'readlink', 'realpath', 'id', 'date', 'cut', 'tr', 'sort', 'awk', 'sed',
    'sleep', 'kill', 'pgrep', 'grep', 'true', 'false', 'dd', 'cmp', 'ls', 'touch', 'mv', 'cp', 'rmdir', 'uname', 'sha256sum', 'flock']) {
    const real = ['/usr/bin', '/bin'].map(d => path.join(d, tool)).find(exists);
    if (real) writeProgram(path.join(bin, tool), '#!/bin/sh\nexec '+ real + ' "$@"\n');
  }
  for (const tool of ['claude', 'code', 'xdg-open', 'open', 'wslview', 'chrome', 'chromium', 'brave-browser']) {
    writeProgram(path.join(bin, tool), '#!/bin/sh\nexit 1\n');
  }
  for (const tool of ['xclip', 'xsel', 'wl-copy']) {
    writeProgram(path.join(bin, tool), '#!/bin/sh\ncat >/dev/null\nprintf x >> "$PINAKO_TEST_CLIPBOARD_STUB"\n');
  }
  return bin;
}
function profile(name, bin, port) {
  const home = path.join(scratch, name);
  mkdir(home);
  const pinako = path.join(home, '.local', 'share', 'pinako');
  const dirs = {
    USERPROFILE: home, APPDATA: path.join(home, 'appdata'), LOCALAPPDATA: path.join(home, 'localappdata'),
    XDG_CONFIG_HOME: path.join(home, '.config'), XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_CACHE_HOME: path.join(home, '.cache'), XDG_STATE_HOME: path.join(home, '.local', 'state'),
    XDG_RUNTIME_DIR: path.join(home, 'runtime'),
  };
  for (const dir of [...Object.values(dirs), pinako]) mkdir(dir);
  const privateTmp = separateTmp || path.join(home, 'system temp');
  mkdir(privateTmp);
  const env = {
    HOME: home, ...dirs, PATH: bin, TMPDIR: privateTmp, TMP: privateTmp, TEMP: privateTmp,
    LANG: 'C.UTF-8', TERM: 'dumb', PINAKO_MCP_PORT: String(port), PINAKO_APP_DIR: pinako,
    PINAKO_SESSION_ROOTS: '{}',
    PINAKO_TEST_CLIPBOARD_STUB: path.join(home, 'clipboard stub used'),
  };
  return { home, pinako, env, service: path.join(pinako, 'pinako-mcp-service'),
    manifest: path.join(pinako, 'pinako-native-host.json'), token: path.join(pinako, 'mcp-auth-token'), port };
}

// Python opens a real PTY and sends a response only once its matching prompt
// arrives. This exercises stdin inheritance through the shell and readline,
// the installer-only optional app prompt, and the final raw-mode key.
// The helper captures product output (which includes the synthetic access URL)
// in memory. It always terminates the child's private process group on error.
const ptyHelper = String.raw`
import json, os, pty, re, select, signal, subprocess, sys, time
program, args, steps = json.loads(sys.argv[1])
dirname = os.path.join(os.environ['HOME'], '.local', 'share', 'pinako')

def private_files(pid):
    return [os.path.join(dirname, n) for n in os.listdir(dirname) if re.fullmatch(r'\.pinako-setup-' + str(pid) + r'-[A-Za-z0-9]{10}', n)]

def running_copy(file):
    # Only this test's unique filename is considered, including a deleted
    # executable a process still has open. No other process is signalled.
    for n in os.listdir('/proc'):
        if not n.isdecimal(): continue
        try: exe = os.readlink('/proc/' + n + '/exe')
        except OSError: continue
        if exe in (file, file + ' (deleted)'): return True
    return False

def drive(args, steps):
    master, slave = pty.openpty()
    p = subprocess.Popen([program, *args], stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
    os.close(slave)
    output = bytearray()
    pos = done = 0
    error = ''
    try:
        end = time.monotonic() + 130
        while time.monotonic() < end:
            ready, _, _ = select.select([master], [], [], .1)
            if ready:
                try: chunk = os.read(master, 65536)
                except OSError: chunk = b''
                if chunk: output.extend(chunk)
                elif p.poll() is not None: break
            if len(output) > 1024 * 1024:
                error = 'installer output limit'; break
            if done < len(steps):
                prompt, answer = steps[done]
                match = re.search(prompt.encode(), output[pos:])
                if match:
                    pos += match.end()
                    done += 1
                    if answer == '@SECOND':
                        files = private_files(p.pid)
                        if len(files) != 1 or not running_copy(files[0]):
                            error = 'first installer lost its temporary executable'; break
                        # Make its file old enough to be a sweep candidate. The
                        # live wrapper must keep it locked while another runs.
                        timestamp = time.time() - 3 * 86400
                        os.utime(files[0], (timestamp, timestamp))
                        second = drive([], [])
                        if second['code'] != 1 or 'another installation is in progress' not in second['output']:
                            error = 'second installer could change files while setup is active'; break
                        if not os.path.isfile(files[0]) or not running_copy(files[0]):
                            error = 'second installer swept the active executable'; break
                        os.write(master, b'x\n')
                    elif answer == '@TERM':
                        files = private_files(p.pid)
                        if len(files) != 1 or not running_copy(files[0]):
                            error = 'interrupted installer lost its executable'; break
                        # Signal the shell, not the child. If it waits for the
                        # foreground service, finish that child through its TTY.
                        os.kill(p.pid, signal.SIGTERM)
                        time.sleep(.25)
                        if running_copy(files[0]):
                            if not os.path.isfile(files[0]) or p.poll() is not None:
                                error = 'wrapper did not wait for its running service'; break
                            os.write(master, b'x\n')
                    else:
                        # The final notice is printed just before setRawMode.
                        time.sleep(.12)
                        os.write(master, answer.encode())
            if p.poll() is not None and not ready: break
        if p.poll() is None: error = error or 'installer timeout'
    finally:
        if p.poll() is None or error:
            try: os.killpg(p.pid, signal.SIGKILL)
            except ProcessLookupError: pass
        p.wait()
        os.close(master)
    return dict(code=p.returncode, done=done, error=error, output=output.decode('utf-8','replace'))

print(json.dumps(drive(args, steps)))
`;
const finalPrompt = ['Press any key to exit', 'x\n'];
function interactive(program, p, args = [], steps = [finalPrompt]) {
  const r = spawnSync('/usr/bin/python3', ['-I', '-c', ptyHelper, JSON.stringify([program, args, steps])], {
    cwd: p.home, env: p.env, encoding: 'utf8', timeout: 270000, maxBuffer: 4 * 1024 * 1024,
  });
  check(r.status === 0, 'PTY helper failed');
  let result;
  try { result = JSON.parse(r.stdout); } catch { throw new Error('PTY helper returned invalid results'); }
  check(!result.error, 'PTY helper failed during a scripted terminal step');
  check(result.done === steps.length, 'Installer never reached an expected prompt');
  return result;
}
function run(program, p, args = []) {
  const r = spawnSync(program, args, { cwd: p.home, env: p.env, timeout: 25000, maxBuffer: 2 * 1024 * 1024, encoding: 'utf8' });
  check(!r.error && r.status !== null, 'Program failed to start or timed out');
  return r;
}
function install(wrapper, p, args, steps) {
  const r = interactive(wrapper, p, args, steps);
  check(r.code === 0, 'Installer returned nonzero');
  check(r.output.includes('Installing Pinako MCP service'), 'Installer did not enter the install flow');
  check(r.output.includes('MCP Server URL'), 'Installer omitted the final instructions');
  check(exists(p.env.PINAKO_TEST_CLIPBOARD_STUB), 'Clipboard stub did not receive the generated URL');
  return r.output;
}
function verifyInstalled(p, fingerprint, allowedId) {
  check(exists(p.service) && fs.statSync(p.service).isFile(), 'Installed service missing');
  check(sha(fs.readFileSync(p.service)) === fingerprint, 'Installed bytes differ from matching service');
  check((fs.statSync(p.service).mode & 0o100) !== 0, 'Installed service is not executable');
  const manifest = readJson(p.manifest);
  check(manifest.path === p.service && manifest.type === 'stdio', 'Native host manifest must point to the installed path');
  if (allowedId) check(manifest.allowed_origins.includes(`chrome-extension://${allowedId}/`), 'Native host allowed ID not forwarded or preserved');
  for (const browser of ['google-chrome', 'chromium']) {
    const link = path.join(p.home, '.config', browser, 'NativeMessagingHosts', 'com.pinako.mcp.json');
    check(fs.lstatSync(link).isSymbolicLink() && fs.realpathSync(link) === p.manifest, 'Synthetic registration does not point to the local manifest');
  }
  check((fs.statSync(p.token).mode & 0o777) === 0o600, 'Access token is not private');
  const token = fs.readFileSync(p.token, 'utf8').trim();
  check(/^[0-9a-f]{64}$/.test(token), 'Missing or malformed access key');
  return token;
}
function verifyPlugin(p, installerOutput) {
  const dest = path.join(p.home, '.claude', 'skills', 'pinako');
  check(!installerOutput.includes('Automatic project context for Claude Code was not set up'), 'Installer could not run the installed service to set up the optional plugin');
  if (!exists(path.join(dest, '.claude-plugin', 'plugin.json'))) {
    // The staging rules currently omit the plugin. Verify the installed path
    // really runs the plugin command and reports intentional absence (exit 3),
    // rather than equating a silently failed installation with missing support.
    const probe = run(p.service, p, ['--install-claude-plugin']);
    check(probe.status === 3 && probe.stdout.includes('not included in this build'), 'Plugin was not installed and the installed service did not report intentional absence');
    check(!exists(dest), 'Plugin-free service left partial plugin files');
    return 'plugin-free build returned exit 3 from the installed service';
  }
  const groups = readJson(path.join(dest, 'hooks', 'hooks.json')).hooks.SessionStart;
  const commands = groups.flatMap(g => g.hooks).filter(h => h.type === 'command');
  check(commands.length > 0 && commands.every(h => h.command === p.service && h.args[0] === '--hook'), 'Plugin runtime points away from the installed service');
  return 'plugin pins its runtime to the installed service';
}
function verifyClient(file, token, command = null) {
  const cfg = readJson(file);
  check(cfg.samplePreference === 'keep' && cfg.mcpServers.other.command === 'fixture-command', 'Unrelated client settings changed');
  const entry = cfg.mcpServers.Pinako;
  check(!!entry, 'Missing client connection');
  const url = `http://127.0.0.1:37421/mcp?token=${token}`;
  check(command ? entry.command === command && entry.args.includes(url) : entry.url === url, 'Client points to the wrong installed service or access key');
}
function fixture(file) {
  writeJson(file, { samplePreference: 'keep', mcpServers: { other: { command: 'fixture-command' } } });
}

function start(p, args = []) {
  const child = spawn(p.service, args, { cwd: p.home, env: p.env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
  children.add(child);
  const result = { child, output: Buffer.alloc(0), done: false, code: null };
  child.on('error', () => { result.done = true; });
  child.stdin.on('error', () => {});
  child.stderr.resume(); // Logs may contain private values. Do not print them.
  child.stdout.on('data', chunk => {
    result.output = Buffer.concat([result.output, chunk]);
    if (result.output.length > 2 * 1024 * 1024) child.kill('SIGKILL');
  });
  child.on('close', code => { result.done = true; result.code = code; children.delete(child); });
  return result;
}
function nativeFrames(bytes) {
  const frames = [];
  for (let at = 0; at + 4 <= bytes.length;) {
    const length = bytes.readUInt32LE(at); at += 4;
    check(length > 0 && length < 1024 * 1024, 'Unexpected native-message framing (did setup run?)');
    if (at + length > bytes.length) break;
    frames.push(JSON.parse(bytes.subarray(at, at + length).toString('utf8'))); at += length;
  }
  return frames;
}
function sendNative(child, message) {
  const body = Buffer.from(JSON.stringify(message)), head = Buffer.alloc(4);
  head.writeUInt32LE(body.length);
  child.stdin.write(Buffer.concat([head, body]));
}
async function health(p, token) {
  try {
    const res = await fetch(`http://127.0.0.1:${p.port}/health`, {
      headers: { Authorization: 'Bearer ' + token }, redirect: 'error', signal: AbortSignal.timeout(1000),
    });
    if (res.ok) return await res.json();
  } catch {}
  return null;
}
async function openBrowser(p, token) {
  const bridge = start(p, ['chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/', '--parent-window=0']);
  await until(() => nativeFrames(bridge.output).some(m => m.type === 'getTree' && m.bridgePackaged === true), 'packaged native getTree');
  const identity = { browserId: 'synthetic-browser', browserBrand: 'Synthetic', userTier: 4 };
  sendNative(bridge.child, { ...identity, type: 'treeResponse', data: { tree: [{ id: 'synthetic', type: 'window', title: 'Synthetic test', children: [] }] } });
  await until(async () => (await health(p, token))?.browsers?.some(b => b.browserId === identity.browserId), 'synthetic native tree response in local health');
  return bridge;
}
async function stop(bridge) {
  if (!bridge.done) bridge.child.kill('SIGTERM');
  await until(() => bridge.done, 'synthetic service exits');
}
// The shim can list its own tools while there is no browser. Exercise the
// packaged entry point, with a closed loopback port and no user settings.
async function catalog(p) {
  const shim = start(p, ['--stdio-mcp', 'http://127.0.0.1:9/mcp']);
  const send = m => shim.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
  send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26',
    capabilities: {}, clientInfo: { name: 'test', version: '1' } } });
  send({ method: 'notifications/initialized' });
  send({ id: 2, method: 'tools/list' });
  let names;
  try {
    await until(() => {
      for (const line of shim.output.toString('utf8').split('\n').slice(0, -1)) {
        const message = JSON.parse(line);
        if (message.id === 2) {
          names = message.result.tools.map(t => t.name).sort();
          return true;
        }
      }
    }, 'tool list', 60000);
  } finally { await stop(shim); }
  check(new Set(names).size === names.length && names.length > 0, 'Missing or duplicate service tools');
  const hash = sha(JSON.stringify(names));
  console.log('Tools ' + names.length + ', SHA-256 ' + hash);
  // Sorted tool names from the preceding packaged service (1.4.1).
  check(names.length === 49 && hash === '579c0c79e478b3dca9c1f2fae7cc0ecd1b9d4259d514960dd626866ec4474601', 'Tool names differ from the previous service');
}

async function main() {
  check(process.platform === 'linux' && ['x64', 'arm64'].includes(process.arch), 'Native Linux x64 or arm64 required');
  check(process.getuid() !== 0, 'Run as a disposable unprivileged Linux user');
  check(process.argv.length === 4, 'Usage: node tests/packaged-linux-setup.mjs <wrapper> <matching service>');
  check(exists('/usr/bin/python3'), 'Python 3 is required for real terminal input');
  const [wrapperInput, serviceInput] = process.argv.slice(2).map(p => path.resolve(p));
  const wrapperBytes = fs.readFileSync(wrapperInput), serviceBytes = fs.readFileSync(serviceInput);
  check(serviceBytes.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])), 'Matching service is not an ELF executable');
  check(serviceBytes[4] === 2 && serviceBytes[5] === 1 && serviceBytes.readUInt16LE(18) === (process.arch === 'x64' ? 62 : 183), 'Service architecture differs from this machine');
  const fingerprint = sha(serviceBytes);
  check(wrapperBytes.subarray(0, 2).toString('ascii') === '#!', 'Input is not the shell installer');
  const boundary = wrapperBytes.indexOf(Buffer.from([0x1f, 0x8b, 8]));
  check(boundary > 0 && boundary < 65536 && !wrapperBytes.subarray(0, boundary).includes(13), 'Wrapper header or gzip boundary is invalid');
  console.log('Wrapper SHA-256 ' + sha(wrapperBytes));
  const port = await getPort();
  // /tmp must support execution for the private home. If /dev/shm is mounted
  // noexec, also prove setup ignores that system temp area. Never mount anything.
  scratch = fs.mkdtempSync('/tmp/pinako packaged Linux ');
  fs.chmodSync(scratch, 0o700);
  const mounts = fs.readFileSync('/proc/mounts', 'utf8').split('\n').map(line => line.split(' '));
  if (mounts.some(fields => fields[1] === '/dev/shm' && fields[3].split(',').includes('noexec'))) {
    separateTmp = fs.mkdtempSync('/dev/shm/pinako-offline-');
  } else throw new Error('Run with a private noexec mount at /dev/shm');
  const bin = makeBin();
  const wrapper = writeProgram(path.join(scratch, 'Pinako setup wrapper'), wrapperBytes);
  console.log(`Linux ${process.arch}, wrapper ${wrapperBytes.length} bytes, service ${serviceBytes.length} bytes, service SHA-256 ${fingerprint}`);

  stage = 'first install without clients and private-file cleanup';
  const empty = profile('no clients', bin, port);
  mkdir(empty.pinako);
  // A demonstrably nonexistent wrapper PID, a definitely live PID, an old
  // lookalike and a fresh leftover. Only the stale regular file is ours.
  const stalePid = 999999999;
  check(!exists(`/proc/${stalePid}`), 'Synthetic stale wrapper PID unexpectedly exists');
  const stale = `.pinako-setup-${stalePid}-AbCdE12345`;
  const fresh = `.pinako-setup-${stalePid}-EfGhI67890`;
  const living = `.pinako-setup-${process.pid}-IjKlM12345`;
  const near = `.pinako-setup-${stalePid}-wrong`;
  const marker = path.join(empty.pinako, 'keep this file');
  fs.writeFileSync(marker, 'synthetic marker', { mode: 0o600 });
  for (const name of [stale, fresh, living, near]) fs.writeFileSync(path.join(empty.pinako, name), 'synthetic leftover', { mode: 0o700 });
  const old = new Date(Date.now() - 3 * 86400000);
  for (const name of [stale, living, near]) fs.utimesSync(path.join(empty.pinako, name), old, old);
  const emptyOutput = install(wrapper, empty);
  check(emptyOutput.includes('No supported AI apps found'), 'Empty home did not follow no-client flow');
  verifyInstalled(empty, fingerprint);
  check(!exists(path.join(empty.pinako, stale)), 'Stale private regular file was not swept');
  for (const name of [fresh, living, near]) check(exists(path.join(empty.pinako, name)), 'Sweep removed a file it must keep');
  check(fs.readFileSync(marker, 'utf8') === 'synthetic marker', 'Sweep changed an unrelated file');
  check(tmpNames(empty).sort().join('\n') === [fresh, living].sort().join('\n'), 'Setup leaked a private executable');
  check(!exists(path.join(empty.home, '.claude.json')), 'No-client run created a client config');
  pass('first install, no clients, private stale-file sweep, no temporary service left');
  if (separateTmp) pass('installation with a noexec system TMPDIR');

  stage = 'first setup with clients and terminal input';
  const p = profile('home with clients', bin, port);
  mkdir(path.join(p.home, '.claude'));
  const claude = path.join(p.home, '.claude.json');
  const desktop = path.join(p.home, '.config', 'Claude', 'claude_desktop_config.json');
  const cursor = path.join(p.home, '.cursor', 'mcp.json');
  const codex = path.join(p.home, '.codex', 'config.toml');
  fixture(claude); fixture(desktop);
  const allow = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const firstOut = install(wrapper, p, [`--also-allow=${allow}`], [['Configure all 2 detected app\\(s\\)\\?', 'y\n'], finalPrompt]);
  const firstToken = verifyInstalled(p, fingerprint, allow);
  verifyClient(claude, firstToken); verifyClient(desktop, firstToken, p.service);
  const pluginResult = verifyPlugin(p, firstOut);
  check(tmpNames(p).length === 0, 'First install leaked an executable');
  pass('first install configures both selected clients; ' + pluginResult);

  stage = 'repeat installation with running packaged native host';
  const before = await openBrowser(p, firstToken);
  const existing = readJson(claude);
  existing.mcpServers.Pinako.startupTimeout = 57;
  writeJson(claude, existing);
  fixture(cursor);
  mkdir(path.dirname(codex));
  const codexOriginal = '# synthetic preferences\nmodel = "synthetic"\n';
  fs.writeFileSync(codex, codexOriginal, { mode: 0o600 });
  const repeatOut = install(wrapper, p, [], [['Connect more apps\\?', 'y\n'], ['Type the numbers of the apps to connect', '1\n'], finalPrompt]);
  check(repeatOut.includes('Your connected AI apps'), 'Reinstall was treated as a fresh setup');
  await until(() => before.done, 'previous installed Bridge stopped after replacement');
  check(verifyInstalled(p, fingerprint, allow) === firstToken, 'Reinstall changed the existing access key');
  verifyClient(claude, firstToken); verifyClient(desktop, firstToken, p.service); verifyClient(cursor, firstToken);
  check(readJson(claude).mcpServers.Pinako.startupTimeout === 57, 'Reinstall did not preserve Pinako entry settings');
  check(fs.readFileSync(codex, 'utf8') === codexOriginal, 'Reinstall connected an unselected optional app');
  verifyPlugin(p, repeatOut);
  check(tmpNames(p).length === 0, 'Reinstall leaked a temporary service');
  pass('repeat install replaces the running service, refreshes settings, connects one optional app');

  stage = 'repeat installation declining optional connection';
  install(wrapper, p, [], [['Connect more apps\\?', 'n\n'], finalPrompt]);
  check(fs.readFileSync(codex, 'utf8') === codexOriginal, 'Reinstall ignored refusal to connect an optional app');
  check(verifyInstalled(p, fingerprint, allow) === firstToken, 'Refused optional setup changed token');
  pass('repeat install honors refusal of optional connections');

  stage = 'installed browser message and installer rotate-token';
  const bridge = await openBrowser(p, firstToken);
  const beforeStat = fs.statSync(p.service);
  const rotated = run(wrapper, p, ['rotate-token']);
  check(rotated.status === 0 && rotated.stdout.includes('New token written') && !rotated.stdout.includes('Installing Pinako MCP service'), 'Installer rotate-token did not take the separate command path');
  const secondToken = verifyInstalled(p, fingerprint, allow);
  check(secondToken !== firstToken && fs.statSync(p.service).ino === beforeStat.ino && !bridge.done, 'Installer rotate-token replaced or stopped the service, or failed to rotate');
  for (const client of [claude, cursor]) verifyClient(client, secondToken);
  verifyClient(desktop, secondToken, p.service);
  check(fs.readFileSync(codex, 'utf8').includes(codexOriginal.trim()), 'Rotate command destroyed unrelated client settings');
  check(fs.readFileSync(codex, 'utf8').includes(`token=${secondToken}`), 'Rotate command failed to update all detected clients');
  await until(async () => {
    const oldHealth = await health(p, firstToken), newHealth = await health(p, secondToken);
    return oldHealth?.ok && !('browsers' in oldHealth) && newHealth?.browsers?.some(b => b.browserId === 'synthetic-browser');
  }, 'revoked old token and working new token on the same running service');
  check(tmpNames(p).length === 0, 'Rotate command left a temporary service');
  pass('installed native-message round trip, rotate-token refreshes client URLs and revokes old auth');

  stage = 'service-only --rotate-token';
  const clientBefore = fs.readFileSync(claude);
  const serviceRotation = run(p.service, p, ['--rotate-token']);
  check(serviceRotation.status === 0, 'Installed --rotate-token failed');
  const thirdToken = fs.readFileSync(p.token, 'utf8').trim();
  check(/^[0-9a-f]{64}$/.test(thirdToken) && thirdToken !== secondToken && fs.readFileSync(claude).equals(clientBefore), 'Installed --rotate-token unexpectedly rewrote clients or failed to rotate');
  await stop(bridge);
  pass('installed --rotate-token retains its separate service-only behavior');

  stage = 'installed --setup rejection, diagnostics and client launch';
  const rejected = run(p.service, p, ['--setup']);
  check(rejected.status !== 0 && !rejected.stdout.includes('Installing Pinako MCP service'), 'Installed service accepted setup');
  check((await health(p, thirdToken)) === null, 'Rejected installed setup started a Bridge');
  check(verifyInstalled(p, fingerprint, allow) === thirdToken, 'Rejected installed setup changed settings');
  const diag = run(p.service, p, ['--diag']);
  check(diag.status === 0 && !diag.stdout.includes('Installing Pinako MCP service'), 'Packaged diagnostic role failed');
  check(diag.stdout.includes('packaged: yes') && diag.stdout.includes('update-trust: production (line 1)')
    && diag.stdout.includes('(linux-' + process.arch + ')'), 'Wrong service identity');
  console.log(diag.stdout.split('\n').filter(line => /^(node|version): /.test(line)).join(', '));
  await catalog(p);
  pass('installed setup rejected, diagnostics and packaged client tool list match');

  stage = 'first install declining all clients';
  const declined = profile('declined clients', bin, port);
  const unused = path.join(declined.home, '.cursor', 'mcp.json');
  fixture(unused);
  const originalUnused = fs.readFileSync(unused);
  const declinedOut = install(wrapper, declined, [], [['Configure all 1 detected app\\(s\\)\\?', 'n\n'], finalPrompt]);
  check(declinedOut.includes('Skipped client configuration') && fs.readFileSync(unused).equals(originalUnused), 'First install changed a declined client');
  verifyInstalled(declined, fingerprint);
  pass('first install honors declining all detected clients');

  function failedWrapper(name, bytes, prepare = () => {}) {
    const p = profile(`failed ${name}`, bin, port);
    prepare(p);
    const file = writeProgram(path.join(scratch, `broken ${name}`), bytes);
    try {
      const res = run(file, p);
      check(res.status !== 0 && !res.stdout.includes('Installing Pinako MCP service'), 'Broken wrapper launched setup or returned success');
      check(!exists(p.service) && !exists(p.manifest) && !exists(p.token) && tmpNames(p).length === 0, 'Broken wrapper left an installed or temporary service');
    } finally {
      if (exists(p.pinako)) fs.chmodSync(p.pinako, 0o700);
    }
  }

  stage = 'bad wrapper header, truncation, gzip corruption and refused write';
  const header = wrapperBytes.subarray(0, boundary).toString('ascii');
  const offset = /^offset=(\d+) *$/m.exec(header);
  check(offset && Number(offset[1]) === boundary + 1, 'Could not identify the fixed-width payload offset in the wrapper');
  const badHeader = Buffer.from(wrapperBytes);
  Buffer.from('1'.padEnd(offset[1].length)).copy(badHeader, offset.index + 'offset='.length);
  failedWrapper('wrong payload offset', badHeader);
  failedWrapper('truncated download', wrapperBytes.subarray(0, wrapperBytes.length - 32));
  const badGzip = Buffer.from(wrapperBytes);
  badGzip[badGzip.length - 8] ^= 0xff; // Break gzip CRC, not shell syntax.
  failedWrapper('gzip checksum', badGzip);
  const wrongHash = Buffer.from(wrapperBytes);
  const pos = header.indexOf(fingerprint);
  check(pos > 0, 'Service fingerprint missing from header');
  wrongHash[pos] = wrongHash[pos] === 48 ? 49 : 48;
  failedWrapper('service fingerprint', wrongHash);
  failedWrapper('refused private write', wrapperBytes, p => {
    mkdir(p.pinako); fs.chmodSync(p.pinako, 0o500);
  });
  pass('bad boundary, truncated download, damaged gzip, and refused write cannot launch a partial service');

  stage = 'two overlapping installers';
  const simultaneous = profile('two active wrappers', bin, port);
  const multi = interactive(wrapper, simultaneous, [], [['Press any key to exit', '@SECOND']]);
  check(multi.code === 0, 'First installer failed after overlapping setup');
  check(tmpNames(simultaneous).length === 0, 'Overlapping installers leaked a temporary executable');
  verifyInstalled(simultaneous, fingerprint);
  pass('second installer is excluded and leaves the active program in place');

  stage = 'interrupted wrapper';
  const interrupted = profile('interrupted setup', bin, port);
  const interruptedResult = interactive(wrapper, interrupted, [], [['Press any key to exit', '@TERM']]);
  check(interruptedResult.code !== 0, 'Interrupted installer returned success');
  check(tmpNames(interrupted).length === 0, 'Interrupted installer left its private executable after exit');
  verifyInstalled(interrupted, fingerprint);
  pass('terminal interruption returns failure and removes the private executable');
}

try {
  await main();
  check(passed === 12, 'Required groups did not all execute');
  console.log(`PASS ${passed} packaged Linux acceptance groups`);
} catch (error) {
  // Fixed messages only. Never include exception details from product output or
  // JSON data, as diagnostics can include the generated local access key.
  const reason = error?.message || '';
  const safe = /(?:token=[0-9a-f]|[0-9a-f]{32,}|https?:\/\/|Unexpected token|JSON)/i.test(reason) ? 'See the named case' : reason;
  console.error(`FAIL ${stage}: ${safe}`);
  process.exitCode = 1;
} finally {
  for (const child of children) {
    if (child.pid) try { process.kill(-child.pid, 'SIGKILL'); } catch {}
  }
  if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
  if (separateTmp) fs.rmSync(separateTmp, { recursive: true, force: true });
}
