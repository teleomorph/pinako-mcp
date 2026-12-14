// Reads one setting out of a Windows program file: its "dependent load flags".
// The setting tells Windows where to look for the DLLs the program names in its
// import table. 0x800 means "System32 only".
//
// Why the build reads it: the GUI installer is started from Downloads, where a
// web page can leave files. Without the setting, Windows loads some DLLs from
// the installer's own folder first, so a planted one would run. The setting is
// put in by installer/src-tauri/build.rs (/DEPENDENTLOADFLAG:0x800) and the
// installer's own tests read it from the test program. This reader lets the
// build check the finished installer itself, so one that lost the setting
// never reaches dist/.

export const SYSTEM32_ONLY = 0x800; // LOAD_LIBRARY_SEARCH_SYSTEM32

// The flags of a program file held in a Buffer. Throws on anything that is not
// a whole Windows program with a load config that carries the field.
export function dependentLoadFlags(buf) {
  const need = (off, len) => {
    if (!Number.isInteger(off) || off < 0 || off + len > buf.length) throw new Error('not a whole Windows program file');
  };
  need(0, 0x40);
  if (buf.readUInt16LE(0) !== 0x5a4d) throw new Error('no MZ header');
  const pe = buf.readUInt32LE(0x3c);
  need(pe, 24);
  if (buf.readUInt32LE(pe) !== 0x00004550) throw new Error('no PE signature');
  const sectionCount = buf.readUInt16LE(pe + 6);
  const optSize = buf.readUInt16LE(pe + 20);
  const opt = pe + 24;
  need(opt, optSize);
  const magic = buf.readUInt16LE(opt);
  let countOff, dirsOff, flagsOff;
  if (magic === 0x20b) { countOff = opt + 108; dirsOff = opt + 112; flagsOff = 0x4e; }      // 64-bit
  else if (magic === 0x10b) { countOff = opt + 92; dirsOff = opt + 96; flagsOff = 0x36; }   // 32-bit
  else throw new Error('unknown program header');
  need(countOff, 4);
  // Entry 10 of the data directories is the load config.
  if (buf.readUInt32LE(countOff) <= 10) throw new Error('no load config');
  need(dirsOff + 10 * 8, 8);
  const rva = buf.readUInt32LE(dirsOff + 10 * 8);
  if (rva === 0) throw new Error('no load config');
  const table = opt + optSize;
  for (let i = 0; i < sectionCount; i++) {
    const sh = table + i * 40;
    need(sh, 40);
    const virtualAddress = buf.readUInt32LE(sh + 12);
    const rawSize = buf.readUInt32LE(sh + 16);
    const rawPointer = buf.readUInt32LE(sh + 20);
    if (rva >= virtualAddress && rva - virtualAddress < rawSize) {
      const off = rawPointer + (rva - virtualAddress);
      need(off, 4);
      if (buf.readUInt32LE(off) < flagsOff + 2) throw new Error('load config too old to carry the flags');
      need(off + flagsOff, 2);
      return buf.readUInt16LE(off + flagsOff);
    }
  }
  throw new Error('load config is in no section');
}

// Throws unless the program in `buf` takes its imported DLLs from System32 only.
export function assertSystem32Only(buf, name) {
  const flags = dependentLoadFlags(buf);
  if (flags !== SYSTEM32_ONLY) {
    throw new Error(
      `${name}: dependent load flags are 0x${flags.toString(16).padStart(4, '0')}, not 0x0800. ` +
      'A DLL left beside this installer would be loaded. See installer/src-tauri/build.rs.',
    );
  }
}
