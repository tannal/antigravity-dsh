#!/usr/bin/env node
/**
 * Antigravity OSS Launcher (`bun start` / `npm start`)
 *
 * Boots the real `@deepseek-ai/dsh` npm dependency with the Antigravity
 * Cordis patch overlay (`antigravity.patch.yml`).
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const patchPath = path.join(rootDir, 'antigravity.patch.yml');
const dshBin = path.join(rootDir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
const brandEntryUrl = pathToFileURL(
  path.join(rootDir, 'packages', 'ui-brand-antigravity', 'lib', 'index.js'),
).href;

const userArgs = process.argv.slice(2);
const mode = ['web', 'tui', 'headless', 'sdk', 'acp', 'plugin'].includes(userArgs[0] || '')
  ? userArgs[0]
  : 'web';
const restArgs = mode === userArgs[0] ? userArgs.slice(1) : userArgs;

const dshHome = process.env.DSH_HOME || process.env.AGY_HOME || path.join(os.homedir(), '.antigravity-dsh');
fs.mkdirSync(dshHome, { recursive: true });
const brandPatchPath = path.join(dshHome, 'antigravity-brand.patch.yml');
fs.writeFileSync(
  brandPatchPath,
  `- insert:\n    - id: ui-brand-antigravity\n      name: ${JSON.stringify(brandEntryUrl)}\n`,
  'utf8',
);

const env = {
  ...process.env,
  DSH_HOME: dshHome,
  DSH_CLIENT_TITLE: process.env.DSH_CLIENT_TITLE || 'Antigravity',
};

const finalArgs =
  mode === 'plugin'
    ? ['plugin', ...restArgs]
    : [mode, '--patch', patchPath, '--patch', brandPatchPath, ...restArgs];

if (mode === 'web' && !restArgs.includes('--dump-config') && !restArgs.includes('--help')) {
  console.log('');
  console.log('  ✦ Antigravity OSS (powered by @deepseek-ai/dsh)');
  console.log(`  ➜ Patch: ${patchPath}`);
  console.log(`  ➜ Home:  ${env.DSH_HOME}`);
  console.log('');
}

// Launch with node (works seamlessly whether invoked via `bun start` or `npm start`)
const child = spawn(process.execPath, [dshBin, ...finalArgs], {
  stdio: 'inherit',
  env,
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    child.kill(sig);
  });
}

child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  process.exit(code ?? 0);
});
