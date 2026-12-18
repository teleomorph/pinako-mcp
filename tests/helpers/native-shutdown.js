// Native lifetime and MCP lifetime are independent. Two real hosts share one
// scratch profile. Their browsers are just length-prefixed pipes. No installer,
// live Bridge, test account or external services.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

export async function scratchBridge() {
  const reservation = net.createServer();
  await new Promise((resolve, reject) => {
    reservation.once('error', reject);
    reservation.listen(0, '127.0.0.1', resolve);
  });
  const { port } = reservation.address();
  await new Promise(resolve => reservation.close(resolve));
  if (port === 37421) return scratchBridge();

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pinako-idle-'));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^PINAKO_/i.test(k)));
  for (const name of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'TMPDIR',
    'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME']) env[name] = dir;
  Object.assign(env, {
    PINAKO_MCP_PORT: String(port), PINAKO_APP_DIR: path.join(dir, 'app'),
    PINAKO_NO_SHELL_OPEN: '1', PINAKO_EMB_DISABLE: '1', PINAKO_FTS_DISABLE: '1', PINAKO_MIGRATE_DISABLE: '1',
  });
  const authDir = path.join(dir, ({
    win32: 'Pinako', linux: '.local/share/pinako', darwin: 'Library/Application Support/Pinako',
  })[process.platform] || '.pinako');
  const token = randomBytes(32).toString('hex');
  fs.mkdirSync(authDir, { recursive: true });
  fs.writeFileSync(path.join(authDir, 'mcp-auth-token'), token, { mode: 0o600 });
  const base = 'http://127.0.0.1:' + port;
  return { base, dir, env, token, url: base + '/mcp?token=' + token };
}

export async function until(predicate, description, ms = 45_000) {
  const end = Date.now() + ms;
  while (!predicate()) {
    assert.ok(Date.now() < end, 'Timed out waiting for ' + description);
    await sleep(30);
  }
}

// The browser answers snapshots automatically but each edit acknowledgement
// belongs to the test, so it can be delayed until the leader is leaving.
function browser(host, env, id, grace) {
  const child = spawn(process.execPath, [host], { windowsHide: true, env: {
    ...env, PINAKO_TEST_NATIVE_GRACE_MS: String(grace), PINAKO_TEST_NATIVE_DRAIN_MS: '4500',
  } });
  const identity = { browserId: id, browserBrand: id, userTier: 4 };
  const b = { child, log: '', edits: [], snapshots: 0 };
  child.stderr.on('data', data => { b.log += data; });
  b.send = message => {
    const body = Buffer.from(JSON.stringify({ ...identity, ...message }));
    const size = Buffer.alloc(4);
    size.writeUInt32LE(body.length);
    child.stdin.write(Buffer.concat([size, body]));
  };
  b.tree = type => b.send({ type, data: { tree: [{ id, type: 'window', title: id, children: [] }] } });
  let buf = Buffer.alloc(0);
  child.stdout.on('data', data => {
    buf = Buffer.concat([buf, data]);
    while (buf.length >= 4 && buf.length >= buf.readUInt32LE(0) + 4) {
      const end = buf.readUInt32LE(0) + 4;
      const msg = JSON.parse(buf.subarray(4, end));
      buf = buf.subarray(end);
      if (msg.type === 'getTree') {
        b.snapshots++;
        if (!child.stdin.writableEnded) b.tree('treeResponse');
      }
      if (msg.type === 'applyEdit') b.edits.push(msg.requestId);
    }
  });
  b.disconnect = async () => {
    child.stdin.end();
    child.stdout.destroy();
    await until(() => b.log.includes('native port closed by the browser'), id + ' EOF');
  };
  return b;
}

async function runPair(host, openSession, kind) {
  const { base, url, env, token, dir } = await scratchBridge();
  const stream = new AbortController();
  const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  const request = async (route, body, extra = {}) => {
    const res = await fetch(base + route, {
      headers: { ...headers, ...extra }, redirect: 'error', signal: AbortSignal.timeout(12_000),
      ...(body && { method: 'POST', body: JSON.stringify(body) }),
    });
    return res.json();
  };
  const edit = browser => request('/edit', { browser, op: { type: 'set_title', nodeId: browser, title: 'probe' } })
    .catch(err => ({ error: { code: err.message } })); // the test holds several requests open at once
  const deadPeer = kind === 'detached';
  const a = browser(host, env, 'first', deadPeer ? 1000 : 3000);
  let b;
  try {
    await until(() => a.log.includes('Listening on') && a.log.includes('Local browser identified'), 'leader');
    b = browser(host, env, 'second', deadPeer ? 9500 : 3000);
    await until(() => a.log.includes('Forwarder SSE connected'), 'forwarder registration');

    if (deadPeer) {
      // The listener is gone before the next five-second poll. The follower
      // still has a long grace, but no browser, so it must never take over.
      await b.disconnect();
      await a.disconnect();
      await until(() => a.child.exitCode === 0, 'listener exit', 6000);
      await until(() => b.child.exitCode === 0, 'detached forwarder exit', 15_000);
      assert.doesNotMatch(b.log, /Forwarder promoted/);
      return;
    }

    const sid = await openSession(url);
    const push = await fetch(url, { signal: stream.signal, redirect: 'error',
      headers: { Accept: 'text/event-stream', 'mcp-session-id': sid } });
    assert.equal(push.status, 200);
    const local = edit('first');
    const sent = edit('second');
    await until(() => a.edits.length === 1 && b.edits.length === 1, 'both edits dispatched');
    await a.disconnect();
    const eof = Date.now();
    // The local reply can no longer arrive. The peer can still answer.
    assert.equal((await local).error?.code, 'EDIT_TIMEOUT');
    assert.equal((await edit('first')).error?.code, 'LEADER_CHANGED');
    assert.doesNotMatch(a.log, /native grace expired/);
    const queued = edit('second');
    await until(() => (a.log.match(/executeEdit: op.type=set_title browserId=second/g) || []).length >= 2, 'queued edit');

    // Exercise the two cancellation sites separately. Leave enough time to
    // see the relay, and require the original deadline even if it arrived late.
    await sleep(1800);
    if (kind === 'hello') b.send({ type: 'productHello', tabs: true, product: 'test' });
    else b.tree('treeUpdate');
    const relay = kind === 'hello' ? 'Registered with the leader by hello' : 'Relayed tree update from second';
    await until(() => kind === 'hello' ? b.log.includes(relay) : b.log.split(relay).length >= 3, kind + ' relayed');
    assert.doesNotMatch(a.log, /native grace expired/);
    await until(() => a.log.includes('native grace expired'), 'grace after ' + kind, 5000);
    assert.ok(Date.now() - eof < 4500, kind + ' restarted the grace timer');
    assert.equal((await edit('second')).error?.code, 'LEADER_CHANGED');
    const data = await request('/mcp', {
      jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_browsers', arguments: {} },
    }, { Accept: 'application/json, text/event-stream', 'mcp-session-id': sid });
    assert.match(data.error?.message, /LEADER_CHANGED/, 'no stale browser list during the drain');

    if (kind === 'update') {
      const requestId = b.edits[0];
      b.send({ type: 'editApplied', requestId, result: { ok: true, requestId } });
      assert.equal((await sent).ok, true);
    } else {
      // No reply from B. The cap must fail the dispatched edit and leave.
      assert.equal((await sent).error?.code, 'EDIT_TIMEOUT');
    }
    assert.equal((await queued).error?.code, 'LEADER_CHANGED');
    await until(() => a.child.exitCode === 0, 'leader exit despite open GET', 3500);
    await until(() => b.log.includes('Forwarder promoted') && b.snapshots >= 2, 'peer takeover', 12_000);
    await until(() => b.log.includes('NM update from second'), 'fresh snapshot after promotion');
    assert.deepEqual((await request('/health')).browsers.map(x => x.browserId), ['second']);
    assert.equal(b.edits.length, 1, 'no queued edit or duplicate sent across handover');
  } finally {
    stream.abort();
    for (const c of [a.child, b?.child]) if (c && c.exitCode == null) c.kill();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
  }
}

export async function checkNativeShutdown(host, openSession, check) {
  for (const kind of ['update', 'hello', 'detached']) {
    console.log('\n  Native port shutdown: ' + kind);
    await runPair(host, openSession, kind);
    check('native port shutdown: ' + kind, true, true);
  }
}
