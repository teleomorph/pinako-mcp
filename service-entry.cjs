'use strict';

// Dispatch before loading either the native host or the interactive installer.
// Only a packaged Linux service in the wrapper's private location can install.
if (process.argv[2] === '--setup') {
  if (typeof __PINAKO_LINUX_SETUP__ !== 'undefined' && __PINAKO_LINUX_SETUP__
      && process.platform === 'linux' && process.pkg && require('./setup/setup-copy.cjs')()) {
    require('./setup/main.js').runSetup();
  } else {
    process.stderr.write('Setup requires the Linux installer.\n');
    process.exitCode = 1;
  }
} else {
  require('./host.js');
}
