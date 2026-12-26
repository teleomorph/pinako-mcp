// Windows only. The .json file is the commit marker for the pair. A failed
// build must never leave an earlier (possibly unsigned) input for Tauri.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const describe = (plain, compressed) => ({
  size: plain.length, sha256: hash(plain),
  compressedSize: compressed.length, compressedSha256: hash(compressed),
});

export function invalidatePayload(service) {
  const prefix = path.basename(service) + '.br';
  const folder = path.dirname(service);
  for (const name of fs.readdirSync(folder)) {
    if (!name.startsWith(prefix)) continue;
    if (/^(?:\.json)?(?:\.tmp-[0-9a-f-]{36})?$/.test(name.slice(prefix.length)))
      fs.unlinkSync(path.join(folder, name));
  }
}

export function verifyPayload(service) {
  const plain = fs.readFileSync(service);
  const compressed = fs.readFileSync(service + '.br');
  const meta = JSON.parse(fs.readFileSync(service + '.br.json', 'utf8'));
  const expected = describe(plain, compressed);
  if (!plain.length || !meta || Object.keys(meta).length !== Object.keys(expected).length
      || Object.keys(expected).some(key => meta?.[key] !== expected[key]))
    throw Error('Windows installer payload does not match this build');
  const { buffer, engine } = brotliDecompressSync(compressed, { info: true, maxOutputLength: plain.length });
  if (engine.bytesWritten !== compressed.length || !buffer.equals(plain))
    throw Error('Windows installer payload failed its round trip');
  return expected;
}

export function makePayload(service) {
  invalidatePayload(service);
  const plain = fs.readFileSync(service);
  const compressed = brotliCompressSync(plain, { params: { [constants.BROTLI_PARAM_QUALITY]: 9 } });
  const out = service + '.br', meta = out + '.json';
  const suffix = '.tmp-' + randomUUID();
  try {
    fs.writeFileSync(out + suffix, compressed, { flag: 'wx' });
    fs.writeFileSync(meta + suffix, JSON.stringify(describe(plain, compressed)), { flag: 'wx' });
    fs.renameSync(out + suffix, out);
    fs.renameSync(meta + suffix, meta);
    return verifyPayload(service);
  } catch (error) {
    invalidatePayload(service);
    throw error;
  }
}
