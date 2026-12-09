/**
 * Live smoke test verifying `antigravity-dsh` boots the real `@deepseek-ai/dsh`
 * server with our `antigravity.patch.yml` overlay and serves the custom
 * `@antigravity-oss/ui-brand-antigravity` browser plugin bundle.
 */

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const launcher = path.join(rootDir, 'bin', 'antigravity.mjs');

test('composes valid Cordis config replacing official brand with Antigravity', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-dsh-cfg-'));
  try {
    const res = spawnSync(process.execPath, [launcher, 'web', '--dump-config'], {
      cwd: rootDir,
      env: { ...process.env, DSH_HOME: tmpHome },
      encoding: 'utf8',
      timeout: 30_000,
    });
    assert.equal(res.status, 0, `dump-config failed:\n${res.stderr}\n${res.stdout}`);
    assert.match(res.stdout, /ui-brand-antigravity/);
    assert.match(res.stdout, /You are Antigravity/);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('boots real @deepseek-ai/dsh web server and serves Antigravity brand client bundle', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-dsh-web-'));
  const child = spawn(process.execPath, [launcher, 'web', '--port', '0', '--no-open'], {
    cwd: rootDir,
    env: { ...process.env, DSH_HOME: tmpHome },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    const fullUrl = await new Promise((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error(`Server boot timed out. Output:\n${buf}`)), 30_000);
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
        reject(new Error(`Server exited early (${code}). Output:\n${buf}`));
      });
    });

    const parsed = new URL(fullUrl);
    // 1. Exchange one-time ?token=... URL for session cookie (DSH responds 302 + Set-Cookie)
    const authRes = await fetch(fullUrl, { redirect: 'manual' });
    const cookie = authRes.headers.get('set-cookie')?.split(';')[0] || '';
    const authHeaders = cookie ? { Cookie: cookie } : {};

    const homeRes = authRes.status === 200 ? authRes : await fetch(`${parsed.origin}/`, { headers: authHeaders });
    assert.equal(homeRes.status, 200, `Home page ${fullUrl} returned ${homeRes.status} (authRes=${authRes.status})`);
    const html = await homeRes.text();
    assert.match(html, /@antigravity-oss\/ui-brand-antigravity/, 'Expected Antigravity plugin in live __DSH_BOOT__ HTML');
    assert.doesNotMatch(html, /"id":"@deepseek-ai\/dsh-client-ui-brand-official"/);
    assert.doesNotMatch(html, /"id":"@deepseek-ai\/dsh-client-ui-settings-account"/);

    // 2. Fetch the exact combo/entry plugin URL from __DSH_BOOT__ and verify AntigravityOrbSvg is served
    const bootMatch = html.match(/globalThis\["__DSH_BOOT__"\]\s*=\s*(\{[\s\S]*?\});?<\/script>/);
    assert.ok(bootMatch, 'Expected globalThis["__DSH_BOOT__"] JSON in HTML');
    const boot = JSON.parse(bootMatch[1]);
    const brandEntry = boot.entries.find((e) => e.id === '@antigravity-oss/ui-brand-antigravity');
    assert.ok(brandEntry, 'Expected @antigravity-oss/ui-brand-antigravity entry in __DSH_BOOT__.entries');

    const pluginRes = await fetch(`${parsed.origin}/${brandEntry.url}`, { headers: authHeaders });
    assert.equal(pluginRes.status, 200, `Expected ${brandEntry.url} HTTP 200, got ${pluginRes.status}`);
    const pluginJs = await pluginRes.text();
    assert.match(pluginJs, /AntigravityOrbSvg/);
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => child.once('exit', r));
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
