import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import { linuxInstaller } from '../setup/linux-installer.js';
assert.throws(() => linuxInstaller(Buffer.alloc(0)));
for (const data of [Buffer.of(13), randomBytes(128 * 1024), Buffer.alloc(1200000, 0x0d)]) {
  const file = linuxInstaller(data);
  const boundary = file.indexOf(Buffer.of(0x1f, 0x8b, 8));
  const header = file.subarray(0, boundary).toString('ascii');
  assert.ok(header.startsWith('#!/bin/sh\nset -eu\n'));
  assert.ok(header.endsWith('exit "$status"\n'));
  assert.ok(!header.includes('\r'));
  assert.equal(Number(header.match(/^offset=(\d+)/m)[1]), boundary + 1);
  assert.ok(header.includes(createHash('sha256').update(data).digest('hex')));
  assert.ok(header.includes('"$tmp" --setup "$@"'));
  const body = file.subarray(boundary);
  assert.deepEqual(body, gzipSync(data, { level: 9 }));
  assert.deepEqual(gunzipSync(body), data);
}
console.log('linux-installer: LF header, exact byte boundary, binary gzip and service digest passed');
