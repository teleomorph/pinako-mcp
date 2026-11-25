// The --stdio-mcp shim and a Bridge whose port is open but slow (its start-up
// scan holds its thread). Run with: node tests/shim-slow-bridge.smoke.js
//
// Some clients keep the first tool list they get for the whole session (Claude's
// Code tab ignores tools/list_changed), so a list answered from the shim's own
// catalog while the Bridge was only slow stays short until the app restarts.
// No Bridge and no browser: a stub on a free port, every settings root a temp
// folder, no host extension.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HOST_JS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'host.js');
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pinako-slow-'));
const ENV = {
  ...process.env, APPDATA: DIR, LOCALAPPDATA: DIR, HOME: DIR, USERPROFILE: DIR, XDG_DATA_HOME: DIR,
  PINAKO_APP_DIR: path.join(DIR, 'app'), PINAKO_HOST_EXT: path.join(DIR, 'none.js'),
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A Bridge that takes every connection at once and answers nothing until `wakeAt`.
// `listDelay`: only its tools/list is slow. No /health, like an older Bridge.
async function stub({ slow = 0, listDelay = 0 } = {}) {
  const wakeAt = Date.now() + slow;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    await sleep(Math.max(0, wakeAt - Date.now()));
    if (req.url !== '/mcp' || req.method !== 'POST') { res.writeHead(404); res.end(); return; }
    const msg = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (msg.id === undefined) { res.writeHead(202); res.end(); return; }
    let result = {};
    if (msg.method === 'initialize') result = { protocolVersion: msg.params.protocolVersion, capabilities: { tools: { listChanged: true } }, serverInfo: { name: 'stub', version: '0' } };
    if (msg.method === 'tools/list') { await sleep(listDelay); result = { tools: [{ name: 'stub_tool', inputSchema: { type: 'object' } }] }; }
    res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 's1' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { port: server.address().port, close: () => { server.closeAllConnections(); server.close(); } };
}

function shim(port, holdMs) {
  const env = holdMs ? { ...ENV, PINAKO_SHIM_LIST_HOLD_MS: String(holdMs) } : ENV;
  const child = spawn(process.execPath, [HOST_JS, '--stdio-mcp', `http://127.0.0.1:${port}/mcp`], { env, stdio: ['pipe', 'pipe', 'ignore'] });
  const got = [];   // { at, msg }
  let buf = '', t0 = 0;
  child.stdout.on('data', (d) => {
    buf += d;
    for (let i; (i = buf.indexOf('\n')) !== -1; buf = buf.slice(i + 1)) got.push({ at: Date.now() - t0, msg: JSON.parse(buf.slice(0, i)) });
  });
  const send = (m) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
  const until = async (pred, ms) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) { const g = got.find((x) => pred(x.msg)); if (g) return g; }
    throw new Error(`nothing matched in ${ms} ms; got ${JSON.stringify(got).slice(0, 600)}`);
  };
  return {
    got, send, until, kill: () => child.kill(),
    answers: () => got.filter((x) => x.msg.id === 2),
    changed: () => got.filter((x) => x.msg.method === 'notifications/tools/list_changed'),
    // The handshake first, so the clock starts when the list is asked for.
    async ask() {
      send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '0' } } });
      await until((m) => m.id === 1, 15000);
      send({ method: 'notifications/initialized' });
      t0 = Date.now();
      send({ id: 2, method: 'tools/list' });
    },
  };
}
const names = (g) => g.msg.result.tools.map((t) => t.name);

let passed = 0;
async function check(name, bridge, holdMs, fn) {
  const b = bridge ? await stub(bridge) : { port: 9, close() {} };
  const s = shim(b.port, holdMs);
  try { await fn(s); passed++; console.log(`  ok  ${name}`); }
  catch (e) { process.exitCode = 1; console.error(`FAIL  ${name}\n${e.message}`); }
  finally { s.kill(); b.close(); }
}

await check('a list asked of a slow Bridge is the Bridge\'s own', { slow: 11000 }, 0, async (s) => {
  await s.ask();
  const a = await s.until((m) => m.id === 2, 24000);
  assert.deepEqual(names(a), ['stub_tool']);
  assert.equal(s.changed().length, 0);
});

await check('the hold runs out: one local answer, then "list again" when the Bridge is back', { slow: 5000 }, 1500, async (s) => {
  await s.ask();
  const a = await s.until((m) => m.id === 2, 4000);
  assert.ok(names(a).includes('get_tree'));
  await s.until((m) => m.method === 'notifications/tools/list_changed', 15000);
  await sleep(1000);
  assert.equal(s.answers().length, 1);
});

await check('a connected Bridge slow over the list itself: the late answer is dropped, "list again" is sent', { listDelay: 4000 }, 1500, async (s) => {
  await s.ask();
  assert.ok(names(await s.until((m) => m.id === 2, 3500)).includes('get_tree'));
  await s.until((m) => m.method === 'notifications/tools/list_changed', 8000);
  assert.equal(s.answers().length, 1);
});

await check('a list the client calls off is not answered', { slow: 4000 }, 1500, async (s) => {
  await s.ask();
  s.send({ method: 'notifications/cancelled', params: { requestId: 2 } });
  await sleep(6500);
  assert.equal(s.answers().length, 0);
});

await check('nothing listening: the local list comes at once', null, 0, async (s) => {
  await s.ask();
  const a = await s.until((m) => m.id === 2, 10000);
  assert.ok(names(a).includes('get_tree'));
  assert.ok(a.at < 4000, `took ${a.at} ms`);
});

await sleep(300);
try { fs.rmSync(DIR, { recursive: true, force: true }); } catch (_) { /* a temp folder; leave it */ }
console.log(process.exitCode ? 'shim-slow-bridge: FAILED' : `shim-slow-bridge: ${passed} passed`);
process.exit();
