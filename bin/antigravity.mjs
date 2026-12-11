#!/usr/bin/env node
/**
 * Antigravity OSS Launcher (`bun start` / `antigravity`)
 *
 * Modes:
 *   hub (default)  — Launch Multi-Machine Antigravity Mission Control (`http://127.0.0.1:3000`)
 *   daemon         — Start Remote Control Daemon on a remote machine (Reverse Tunnel or Direct)
 *   single         — Boot single-machine `@deepseek-ai/dsh web` directly (no fleet shell)
 *   tui / headless / sdk / acp / plugin — Forward directly to `@deepseek-ai/dsh` with Antigravity overlay
 */

import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { startRemoteDaemon } from '../src/daemon.mjs';
import { DSH_BIN, ensureBrandPatch, PATCH_PATH } from '../src/dsh-runner.mjs';
import { startMissionControlHub } from '../src/hub.mjs';
import { startRelayServer } from '../src/relay.mjs';

function parseFlagValue(args, flag) {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] ? args[i + 1] : undefined;
}

const rawArgs = process.argv.slice(2);
const knownModes = new Set(['hub', 'daemon', 'relay', 'single', 'web', 'tui', 'headless', 'sdk', 'acp', 'plugin']);
const mode = knownModes.has(rawArgs[0] || '') ? rawArgs[0] : 'hub';
const restArgs = knownModes.has(rawArgs[0] || '') ? rawArgs.slice(1) : rawArgs;

if (mode === 'hub') {
  const host = parseFlagValue(restArgs, '--host') || process.env.HOST || '127.0.0.1';
  const portRaw = parseFlagValue(restArgs, '--port');
  const port = portRaw !== undefined ? Number(portRaw) : Number(process.env.PORT || 3000);
  const secret = parseFlagValue(restArgs, '--secret') || process.env.AGY_HUB_SECRET;
  const relay = parseFlagValue(restArgs, '--relay') || process.env.AGY_RELAY_URL || '';
  const fleet = parseFlagValue(restArgs, '--fleet') || process.env.AGY_FLEET || 'default';
  const relayToken = parseFlagValue(restArgs, '--token') || process.env.AGY_RELAY_TOKEN || '';
  const e2eeKey = parseFlagValue(restArgs, '--e2ee-key') || process.env.AGY_E2EE_KEY || '';

  const hub = await startMissionControlHub({ host, port, secret, relay, fleet, relayToken, e2eeKey });
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, async () => {
      await hub.stop();
      process.exit(0);
    });
  }
} else if (mode === 'relay') {
  const host = parseFlagValue(restArgs, '--host') || process.env.HOST || '0.0.0.0';
  const portRaw = parseFlagValue(restArgs, '--port');
  const port = portRaw !== undefined ? Number(portRaw) : Number(process.env.PORT || 8787);
  const token = parseFlagValue(restArgs, '--token') || parseFlagValue(restArgs, '--secret') || process.env.AGY_RELAY_TOKEN;
  const strictAuth = restArgs.includes('--strict-auth') || process.env.AGY_RELAY_STRICT_AUTH === '1';

  const relay = await startRelayServer({ host, port, token, strictAuth });
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, async () => {
      await relay.stop();
      process.exit(0);
    });
  }
} else if (mode === 'daemon') {
  const name = parseFlagValue(restArgs, '--name') || os.hostname().toLowerCase().replace(/[^a-z0-9_-]/g, '-').slice(0, 28);
  const hub = parseFlagValue(restArgs, '--hub') || process.env.AGY_HUB_URL || '';
  const relay = parseFlagValue(restArgs, '--relay') || process.env.AGY_RELAY_URL || '';
  const fleet = parseFlagValue(restArgs, '--fleet') || process.env.AGY_FLEET || 'default';
  const token = parseFlagValue(restArgs, '--token') || process.env.AGY_RELAY_TOKEN || '';
  const e2eeKey = parseFlagValue(restArgs, '--e2ee-key') || process.env.AGY_E2EE_KEY || '';
  const secret = parseFlagValue(restArgs, '--secret') || process.env.AGY_SECRET || '';
  const hasOutbound = Boolean(hub || relay);
  const host = parseFlagValue(restArgs, '--host') || (hasOutbound ? '127.0.0.1' : '0.0.0.0');
  const portRaw = parseFlagValue(restArgs, '--port');
  const port = portRaw !== undefined ? Number(portRaw) : hasOutbound ? 0 : 4100;
  const workspace = parseFlagValue(restArgs, '--workspace') || process.cwd();

  const daemon = await startRemoteDaemon({ name, hub, relay, fleet, token, e2eeKey, secret, host, port, workspace });
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, async () => {
      await daemon.stop();
      process.exit(0);
    });
  }
} else {
  // Direct pass-through to @deepseek-ai/dsh (single/web/tui/headless/sdk/acp/plugin)
  const dshMode = mode === 'single' ? 'web' : mode;
  const dshHome = process.env.DSH_HOME || process.env.AGY_HOME || path.join(os.homedir(), '.antigravity-dsh');
  const brandPatchPath = ensureBrandPatch(dshHome);

  const env = {
    ...process.env,
    DSH_HOME: dshHome,
    DSH_CLIENT_TITLE: process.env.DSH_CLIENT_TITLE || 'Antigravity',
  };

  const finalArgs =
    dshMode === 'plugin'
      ? ['plugin', ...restArgs]
      : [dshMode, '--patch', PATCH_PATH, '--patch', brandPatchPath, ...restArgs];

  const child = spawn(process.execPath, [DSH_BIN, ...finalArgs], { stdio: 'inherit', env });
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => child.kill(sig));
  }
  child.on('exit', (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    process.exit(code ?? 0);
  });
}
