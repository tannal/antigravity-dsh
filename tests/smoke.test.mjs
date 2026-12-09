/**
 * Live end-to-end tests for Antigravity Mission Control Hub + Remote Control Daemon:
 *   1. Cordis patch overlay composes cleanly (Antigravity brand + no DeepSeek account login)
 *   2. Master Hub boots local @deepseek-ai/dsh engine and serves Mission Control UI
 *   3. Remote Control Daemon connects via Outbound WebSocket Reverse Tunnel, registers
 *      in the Fleet, caches offline state locally, and proxies live HTTP requests to
 *      the remote machine's `@deepseek-ai/dsh` engine!
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { startRemoteDaemon } from '../src/daemon.mjs';
import { startMissionControlHub } from '../src/hub.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const launcher = path.join(rootDir, 'bin', 'antigravity.mjs');

test('composes valid Cordis config with Antigravity brand & pure API-key mode', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-dsh-cfg-'));
  try {
    const res = spawnSync(process.execPath, [launcher, 'single', '--dump-config'], {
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

test('Master Hub + Remote Control Daemon over WebSocket Reverse Tunnel works end-to-end', async () => {
  const tmpHubHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hub-'));
  const tmpRemoteHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-remote-'));

  const hub = await startMissionControlHub({
    port: 0,
    agyHome: tmpHubHome,
    secret: 'test-pair-secret',
    quiet: true,
  });

  let daemon = null;
  try {
    // 1. Mission Control Shell renders at /
    const uiRes = await fetch(`${hub.url}/`);
    assert.equal(uiRes.status, 200);
    const uiHtml = await uiRes.text();
    assert.match(uiHtml, /Antigravity Mission Control/);

    // 2. Local node is proxied seamlessly at /nodes/local/ with zero token prompt
    const localRes = await fetch(`${hub.url}/nodes/local/`);
    assert.equal(localRes.status, 200);
    const localHtml = await localRes.text();
    assert.match(localHtml, /@antigravity-oss\/ui-brand-antigravity/);
    assert.doesNotMatch(localHtml, /"id":"@deepseek-ai\/dsh-client-ui-settings-account"/);

    // 3. Spin up a Remote Control Daemon connecting via Outbound WebSocket Reverse Tunnel
    daemon = await startRemoteDaemon({
      name: 'gpu-box',
      hub: hub.url,
      secret: hub.secret,
      dshHome: tmpRemoteHome,
      quiet: true,
    });

    // Wait for hello handshake
    let fleet = null;
    for (let i = 0; i < 20; i++) {
      fleet = await (await fetch(`${hub.url}/api/hub/fleet`)).json();
      if (fleet.nodes.some((n) => n.id === 'gpu-box' && n.online && n.telemetry?.hostname)) break;
      await new Promise((r) => setTimeout(r, 150));
    }

    const remoteNode = fleet.nodes.find((n) => n.id === 'gpu-box');
    assert.ok(remoteNode, 'Expected gpu-box to register in Hub fleet');
    assert.equal(remoteNode.online, true);
    assert.equal(remoteNode.kind, 'tunnel');
    assert.ok(remoteNode.telemetry.hostname, 'Expected remote telemetry');

    // 4. Proxy a live HTTP request through the Hub's Reverse Tunnel to remote machine's DSH!
    const remoteRes = await fetch(`${hub.url}/nodes/gpu-box/`);
    assert.equal(remoteRes.status, 200, `Expected tunneled /nodes/gpu-box/ HTTP 200, got ${remoteRes.status}`);
    const remoteHtml = await remoteRes.text();
    assert.match(remoteHtml, /@antigravity-oss\/ui-brand-antigravity/);

    // 5. Verify local standby cache file was persisted on the Hub
    const cacheFile = path.join(tmpHubHome, 'cache', 'nodes', 'gpu-box.json');
    assert.ok(fs.existsSync(cacheFile), 'Expected Hub local node cache file');
  } finally {
    if (daemon) await daemon.stop();
    await hub.stop();
    fs.rmSync(tmpHubHome, { recursive: true, force: true });
    fs.rmSync(tmpRemoteHome, { recursive: true, force: true });
  }
});
