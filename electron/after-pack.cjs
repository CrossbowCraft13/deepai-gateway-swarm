const { chmod, rename, writeFile } = require('node:fs/promises');
const { join } = require('node:path');

module.exports = async function afterPack(context) {
  if (context.electronPlatformName !== 'linux') return;

  const appDir = context.appOutDir;
  const executable = join(appDir, 'deepai-gateway');
  const electronBinary = join(appDir, 'deepai-gateway-bin');
  await rename(executable, electronBinary);
  await writeFile(executable, [
    '#!/bin/sh',
    '# Electron treats this variable as a request to run as Node.js, not as a desktop app.',
    'unset ELECTRON_RUN_AS_NODE',
    'exec "$(dirname "$0")/deepai-gateway-bin" "$@"',
    '',
  ].join('\n'), { mode: 0o755 });
  await chmod(executable, 0o755);
};
