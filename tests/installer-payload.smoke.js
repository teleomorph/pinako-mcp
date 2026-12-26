import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { brotliDecompressSync } from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { invalidatePayload, makePayload, verifyPayload } from '../setup/installer-payload.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'installer-payload-'));
try {
  const service = path.join(dir, 'pinako-mcp-service.exe');
  const br = service + '.br', json = br + '.json';
  const plain = Buffer.from('checked service including timestamp'.repeat(1000));
  fs.writeFileSync(service, plain);
  assert.throws(() => verifyPayload(service));
  fs.writeFileSync(br + '.tmp-' + randomUUID(), 'partial');
  fs.writeFileSync(json + '.tmp-' + randomUUID(), 'partial');
  fs.writeFileSync(br + '.save', 'archive');
  const meta = makePayload(service);
  const payload = fs.readFileSync(br);
  assert.ok(payload.length < plain.length);
  assert.deepEqual(brotliDecompressSync(payload), plain);
  assert.deepEqual(verifyPayload(service), meta);
  fs.writeFileSync(json, JSON.stringify({ ...meta, extra: true }));
  assert.throws(() => verifyPayload(service));
  for (const key of Object.keys(meta)) {
    fs.writeFileSync(json, JSON.stringify({ ...meta, [key]: meta[key] + 1 }));
    assert.throws(() => verifyPayload(service));
  }
  fs.writeFileSync(json, JSON.stringify(meta));
  fs.writeFileSync(service, Buffer.alloc(plain.length));
  assert.throws(() => verifyPayload(service));
  makePayload(service);
  fs.writeFileSync(json, JSON.stringify(meta));
  assert.throws(() => verifyPayload(service));
  fs.writeFileSync(service, plain);
  for (const broken of [payload.subarray(0, -1), Buffer.alloc(payload.length), Buffer.concat([payload, Buffer.of(42)])]) {
    fs.writeFileSync(br, broken);
    fs.writeFileSync(json, JSON.stringify({ ...meta, compressedSize: broken.length,
      compressedSha256: createHash('sha256').update(broken).digest('hex') }));
    assert.throws(() => verifyPayload(service));
  }
  makePayload(service);
  invalidatePayload(service);
  assert.deepEqual(fs.readdirSync(dir).sort(), [path.basename(service), path.basename(br) + '.save']);
  assert.deepEqual(fs.readFileSync(service), plain);
  fs.writeFileSync(service, '');
  assert.throws(() => makePayload(service));
  assert.ok(!fs.existsSync(json) && !fs.existsSync(br));
  console.log('installer-payload: pair, corruption, truncation, trailing data, stale files and failure cleanup passed');
} finally { fs.rmSync(dir, { recursive: true, force: true }); }
