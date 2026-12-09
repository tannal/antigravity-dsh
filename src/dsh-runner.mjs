/**
 * Shared helper to spawn a real `@deepseek-ai/dsh web` instance with the
 * Antigravity Cordis overlay, capture its ephemeral loopback port, and
 * exchange its one-time `?token=...` URL for a reusable DSH session Cookie.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, '..');
export const PATCH_PATH = path.join(ROOT_DIR, 'antigravity.patch.yml');
export const DSH_BIN = path.join(ROOT_DIR, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
export const BRAND_ENTRY_URL = pathToFileURL(
  path.join(ROOT_DIR, 'packages', 'ui-brand-antigravity', 'lib', 'index.js'),
).href;

export function ensureBrandPatch(dshHome) {
  fs.mkdirSync(dshHome, { recursive: true });
  const brandPatchPath = path.join(dshHome, 'antigravity-brand.patch.yml');
  fs.writeFileSync(
    brandPatchPath,
    `- insert:\n    - id: ui-brand-antigravity\n      name: ${JSON.stringify(BRAND_ENTRY_URL)}\n`,
    'utf8',
  );
  return brandPatchPath;
}

export function collectMachineTelemetry(workspaceDir) {
  return {
    hostname: os.hostname(),
    platform: process.platform,
    arch: process.arch,
    cpus: os.cpus().length,
    totalMemGB: Number((os.totalmem() / 1024 ** 3).toFixed(1)),
    workspace: path.resolve(workspaceDir || process.cwd()),
    nodeVersion: process.version,
  };
}

/**
 * Starts a local `@deepseek-ai/dsh web` engine on an ephemeral port and
 * exchanges its auth token for a session cookie so the Hub/Daemon can proxy cleanly.
 */
export async function startLocalDshEngine(opts = {}) {
  const dshHome = opts.dshHome || process.env.DSH_HOME || process.env.AGY_HOME || path.join(os.homedir(), '.antigravity-dsh');
  const brandPatchPath = ensureBrandPatch(dshHome);
  const trustedHosts = opts.trustedHosts || ['127.0.0.1', 'localhost'];

  const args = [
    DSH_BIN,
    'web',
    '--patch',
    PATCH_PATH,
    '--patch',
    brandPatchPath,
    '--host',
    '127.0.0.1',
    '--port',
    String(opts.port ?? 0),
    '--no-open',
  ];

  if (opts.publicUrl) {
    args.push('--public-url', opts.publicUrl);
  }
  for (const host of trustedHosts) {
    args.push('--trusted-host', host);
  }

  const env = {
    ...process.env,
    DSH_HOME: dshHome,
    DSH_CLIENT_TITLE: process.env.DSH_CLIENT_TITLE || 'Antigravity',
  };

  const child = spawn(process.execPath, args, {
    cwd: opts.workspaceDir || process.cwd(),
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const bootUrl = await new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(`DSH engine startup timed out after 30s.\nOutput:\n${buf}`));
    }, 30_000);

    const onData = (chunk) => {
      const text = chunk.toString('utf8');
      buf += text;
      const m = buf.match(/http:\/\/127\.0\.0\.1:\d+[^\s\x1b]*/);
      if (m) {
        clearTimeout(timer);
        resolve(m[0]);
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`DSH engine exited prematurely (code=${code}).\nOutput:\n${buf}`));
    });
  });

  const parsed = new URL(bootUrl);
  const authRes = await fetch(bootUrl, { redirect: 'manual' });
  const cookie = authRes.headers.get('set-cookie')?.split(';')[0] || '';

  return {
    origin: parsed.origin,
    port: Number(parsed.port),
    bootUrl,
    cookie,
    dshHome,
    child,
    async stop() {
      if (child.exitCode !== null) return;
      child.kill('SIGTERM');
      await new Promise((r) => {
        const t = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {}
          r();
        }, 4000);
        child.once('exit', () => {
          clearTimeout(t);
          r();
        });
      });
    },
  };
}
