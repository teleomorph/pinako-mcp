// The build's check that the finished GUI installer takes its imported DLLs
// from System32 only (setup/pe-load-flags.js). Made-up program files, in memory:
// nothing is built and nothing is run.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { dependentLoadFlags, assertSystem32Only, SYSTEM32_ONLY } from '../setup/pe-load-flags.js';

// The smallest file the reader accepts: headers, one section, and a load config
// inside that section. `bits` is 64 or 32; `flags` goes in the field under test.
function program({ bits = 64, flags = 0, configSize = 0x140, dirCount = 16, configRva = 0x2010 } = {}) {
  const buf = Buffer.alloc(0x800);
  buf.writeUInt16LE(0x5a4d, 0);            // MZ
  const pe = 0x80;
  buf.writeUInt32LE(pe, 0x3c);
  buf.writeUInt32LE(0x00004550, pe);       // PE\0\0
  buf.writeUInt16LE(1, pe + 6);            // one section
  const optSize = bits === 64 ? 240 : 224;
  buf.writeUInt16LE(optSize, pe + 20);
  const opt = pe + 24;
  buf.writeUInt16LE(bits === 64 ? 0x20b : 0x10b, opt);
  const countOff = opt + (bits === 64 ? 108 : 92);
  buf.writeUInt32LE(dirCount, countOff);
  buf.writeUInt32LE(configRva, countOff + 4 + 10 * 8);
  const sh = opt + optSize;
  buf.writeUInt32LE(0x2000, sh + 12);      // the section sits at address 0x2000 in memory
  buf.writeUInt32LE(0x400, sh + 16);       // 0x400 bytes of it are in the file
  buf.writeUInt32LE(0x400, sh + 20);       // starting at file offset 0x400
  const cfg = 0x400 + 0x10;                // so address 0x2010 is file offset 0x410
  buf.writeUInt32LE(configSize, cfg);
  buf.writeUInt16LE(flags, cfg + (bits === 64 ? 0x4e : 0x36));
  return buf;
}

// The field is read where each kind of program keeps it.
assert.equal(dependentLoadFlags(program({ bits: 64, flags: 0x800 })), 0x800);
assert.equal(dependentLoadFlags(program({ bits: 32, flags: 0x800 })), 0x800);
assert.equal(dependentLoadFlags(program({ bits: 64, flags: 0 })), 0);
assert.equal(SYSTEM32_ONLY, 0x800);

// The build's check passes only on exactly "System32 only".
assertSystem32Only(program({ flags: 0x800 }), 'ok.exe');
assert.throws(() => assertSystem32Only(program({ flags: 0 }), 'old.exe'), /old\.exe: dependent load flags are 0x0000/);
// "The usual folders" (0x1000) still includes the installer's own folder.
assert.throws(() => assertSystem32Only(program({ flags: 0x1000 }), 'loose.exe'), /0x1000, not 0x0800/);

// A file the reader cannot vouch for is an error, never "no flags".
assert.throws(() => dependentLoadFlags(Buffer.from('JUNK\0\x01\x02\x03')), /not a whole Windows program file/);
assert.throws(() => dependentLoadFlags(Buffer.alloc(0x800)), /no MZ header/);
assert.throws(() => dependentLoadFlags(program({ dirCount: 10 })), /no load config/);
assert.throws(() => dependentLoadFlags(program({ configRva: 0 })), /no load config/);
assert.throws(() => dependentLoadFlags(program({ configRva: 0x9000 })), /in no section/);
// A load config from before Windows 10 is too short to hold the field.
assert.throws(() => dependentLoadFlags(program({ configSize: 0x40 })), /too old/);
// A file cut short inside the load config.
assert.throws(() => dependentLoadFlags(program({ flags: 0x800 }).subarray(0, 0x420)), /not a whole Windows program file/);

// A real program file is read without an error (Node itself, on Windows).
if (process.platform === 'win32') {
  const flags = dependentLoadFlags(fs.readFileSync(process.execPath));
  assert.ok(Number.isInteger(flags) && flags >= 0 && flags <= 0xffff, `node.exe flags: ${flags}`);
}

console.log('pe-load-flags: ok');
