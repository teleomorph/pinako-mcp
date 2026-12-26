'use strict';
// Only the executing, owner-private file made by our parent shell. The
// inherited read descriptor also keeps the wrapper's sweep lock alive.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

module.exports = function setupCopy() {
  try {
    const dir = path.join(os.homedir(), '.local', 'share', 'pinako');
    const name = path.basename(process.execPath);
    if (!/^\.pinako-setup-[1-9]\d*-[A-Za-z0-9]{10}$/.test(name)
        || name.split('-')[2] !== String(process.ppid)
        || path.dirname(process.execPath) !== fs.realpathSync(dir)) return false;
    const file = fs.lstatSync(process.execPath, { bigint: true });
    if (!file.isFile() || file.nlink !== 1n || file.uid !== BigInt(process.getuid())
        || (file.mode & 0o7777n) !== 0o700n) return false;
    const same = other => other.dev === file.dev && other.ino === file.ino;
    return same(fs.statSync('/proc/self/exe', { bigint: true })) && same(fs.fstatSync(9, { bigint: true }));
  } catch { return false; }
};
