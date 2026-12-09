#!/usr/bin/env node
/**
 * Antigravity Remote Control Daemon (`antigravity daemon` / `bun run daemon`)
 *
 * Run this on any remote machine (VPS, GPU server, Colab, Mac mini, office PC) to expose
 * its real `@deepseek-ai/dsh` agent engine to your Antigravity Mission Control Hub:
 *
 *   Mode A — Outbound Reverse Tunnel (works behind NAT/firewalls/Colab with NO public IP!):
 *     antigravity daemon --name gpu-box --hub http://<your-hub>:3000 --secret <hub-secret>
 *
 *   Mode B — Direct Daemon Server (for Tailscale / LAN / VPN / SSH port-forward):
 *     antigravity daemon --name gpu-box --host 0.0.0.0 --port 4100 --secret <daemon-secret>
 */

import crypto from 'node:crypto';
import http from 'node:http';
import os from 'node:os';
import WebSocket from 'ws';
import { collectMachineTelemetry, startLocalDshEngine } from './dsh-runner.mjs';

function parseFlags(argv) {
  const out = {
    name: os.hostname().toLowerCase().replace(/[^a-z0-9_-]/g, '-').slice(0, 28) || 'remote',
    hub: process.env.AGY_HUB_URL || '',
    secret: process.env.AGY_SECRET || '',
    host: '127.0.0.1',
    port: 0,
    workspace: process.cwd(),
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--name' && argv[i + 1]) out.name = argv[++i];
    else if (a === '--hub' && argv[i + 1]) out.hub = argv[++i];
    else if (a === '--secret' && argv[i + 1]) out.secret = argv[++i];
    else if (a === '--host' && argv[i + 1]) out.host = argv[++i];
    else if (a === '--port' && argv[i + 1]) out.port = Number(argv[++i]);
    else if (a === '--workspace' && argv[i + 1]) out.workspace = argv[++i];
  }
  return out;
}

/**
 * Proxies one HTTP/SSE request over the outbound WebSocket Reverse Tunnel to local DSH.
 */
async function handleTunneledHttpRequest(ws, dsh, msg) {
  const { reqId, method, path: reqPath, headers: inHeaders, bodyBase64 } = msg;
  const targetUrl = `${dsh.origin}${reqPath}`;
  const reqHeaders = new Headers();

  for (const [k, v] of Object.entries(inHeaders || {})) {
    const low = k.toLowerCase();
    if (['host', 'connection', 'content-length', 'accept-encoding', 'cookie', 'origin', 'referer'].includes(low)) {
      continue;
    }
    if (typeof v === 'string') reqHeaders.set(k, v);
  }
  if (dsh.cookie) reqHeaders.set('cookie', dsh.cookie);
  reqHeaders.set('origin', dsh.origin);

  const ac = new AbortController();
  const bodyBuf = bodyBase64 ? Buffer.from(bodyBase64, 'base64') : undefined;

  try {
    const res = await fetch(targetUrl, {
      method: method || 'GET',
      headers: reqHeaders,
      body: method === 'GET' || method === 'HEAD' ? undefined : bodyBuf,
      redirect: 'manual',
      signal: ac.signal,
    });

    const resHeaders = {};
    res.headers.forEach((val, key) => {
      const low = key.toLowerCase();
      if (!['transfer-encoding', 'connection', 'content-encoding', 'content-length', 'set-cookie'].includes(low)) {
        resHeaders[key] = val;
      }
    });

    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'res_head', reqId, status: res.status, headers: resHeaders }));
    }

    if (res.body) {
      const reader = res.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (ws.readyState !== WebSocket.OPEN) {
          ac.abort();
          break;
        }
        ws.send(JSON.stringify({ type: 'res_chunk', reqId, chunk: Buffer.from(value).toString('base64') }));
      }
    }

    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'res_end', reqId }));
    }
  } catch (err) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'res_error', reqId, error: String(err) }));
    }
  }
}

export async function startRemoteDaemon(rawOpts = {}) {
  const opts = {
    name: rawOpts.name || os.hostname().toLowerCase().replace(/[^a-z0-9_-]/g, '-').slice(0, 28) || 'remote',
    hub: rawOpts.hub || '',
    secret: rawOpts.secret || crypto.randomBytes(12).toString('hex'),
    host: rawOpts.host || '127.0.0.1',
    port: rawOpts.port ?? (rawOpts.hub ? 0 : 4100),
    workspace: rawOpts.workspace || process.cwd(),
    dshHome: rawOpts.dshHome,
  };

  const telemetry = collectMachineTelemetry(opts.workspace);
  const dsh = await startLocalDshEngine({
    workspaceDir: opts.workspace,
    dshHome: opts.dshHome,
    trustedHosts: ['127.0.0.1', 'localhost'],
  });

  let directServer = null;
  let tunnelWs = null;
  let stopped = false;
  let reconnectTimer = null;

  // Mode B: Direct authenticated HTTP+SSE proxy server (optional when running in tunnel-only mode unless port specified)
  if (!opts.hub || opts.port > 0) {
    directServer = http.createServer(async (req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');

      // Authenticate daemon control requests via x-agy-secret header or ?secret=
      const providedSecret = req.headers['x-agy-secret'] || url.searchParams.get('secret') || '';
      if (opts.secret && providedSecret !== opts.secret) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unauthorized: invalid x-agy-secret' }));
        return;
      }

      if (url.pathname === '/_agy/info') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            name: opts.name,
            mode: 'direct',
            online: true,
            startedAt: new Date().toISOString(),
            ...telemetry,
          }),
        );
        return;
      }

      // Proxy directly to local DSH with local DSH cookie
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = chunks.length ? Buffer.concat(chunks) : undefined;

      const fwdHeaders = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        const low = k.toLowerCase();
        if (['host', 'connection', 'content-length', 'accept-encoding', 'cookie', 'x-agy-secret', 'origin', 'referer'].includes(low)) {
          continue;
        }
        if (typeof v === 'string') fwdHeaders.set(k, v);
      }
      if (dsh.cookie) fwdHeaders.set('cookie', dsh.cookie);
      fwdHeaders.set('origin', dsh.origin);

      try {
        const upstream = await fetch(`${dsh.origin}${url.pathname}${url.search}`, {
          method: req.method,
          headers: fwdHeaders,
          body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body,
          redirect: 'manual',
        });
        const outHeaders = {};
        upstream.headers.forEach((v, k) => {
          const low = k.toLowerCase();
          if (!['transfer-encoding', 'connection', 'content-encoding', 'content-length', 'set-cookie'].includes(low)) {
            outHeaders[k] = v;
          }
        });
        res.writeHead(upstream.status, outHeaders);
        if (upstream.body) {
          const reader = upstream.body.getReader();
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            res.write(Buffer.from(value));
          }
        }
        res.end();
      } catch (err) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `Upstream DSH proxy error: ${err}` }));
      }
    });

    await new Promise((resolve) => directServer.listen(opts.port, opts.host, resolve));
  }

  // Mode A: Outbound Reverse Tunnel to Master Hub
  const connectTunnel = () => {
    if (!opts.hub || stopped) return;
    const hubUrl = new URL(opts.hub);
    const wsProto = hubUrl.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${wsProto}//${hubUrl.host}/api/hub/tunnel?name=${encodeURIComponent(opts.name)}&secret=${encodeURIComponent(opts.secret)}`;

    const ws = new WebSocket(wsUrl);
    tunnelWs = ws;

    ws.on('open', () => {
      ws.send(
        JSON.stringify({
          type: 'hello',
          name: opts.name,
          telemetry,
        }),
      );
      if (!rawOpts.quiet) {
        console.log(`  ✓ Connected reverse tunnel "${opts.name}" -> ${opts.hub}`);
      }
    });

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString('utf8'));
      } catch {
        return;
      }
      if (msg.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong', ts: Date.now(), telemetry }));
      } else if (msg.type === 'http_req') {
        void handleTunneledHttpRequest(ws, dsh, msg);
      }
    });

    ws.on('close', () => {
      if (!stopped) {
        reconnectTimer = setTimeout(connectTunnel, 3000);
      }
    });
    ws.on('error', () => {
      // handled by close reconnect
    });
  };

  if (opts.hub) connectTunnel();

  const boundAddr = directServer ? directServer.address() : null;
  const directUrl = boundAddr && typeof boundAddr === 'object' ? `http://${opts.host === '0.0.0.0' ? '127.0.0.1' : opts.host}:${boundAddr.port}` : null;

  if (!rawOpts.quiet) {
    console.log('');
    console.log(`  ✦ Antigravity Remote Control Daemon [${opts.name}]`);
    console.log(`  ➜ Host:      ${telemetry.hostname} (${telemetry.platform}/${telemetry.arch}, ${telemetry.cpus} vCPU, ${telemetry.totalMemGB}GB)`);
    console.log(`  ➜ Workspace: ${telemetry.workspace}`);
    console.log(`  ➜ Engine:    ${dsh.origin} (@deepseek-ai/dsh)`);
    if (opts.hub) console.log(`  ➜ Tunnel:    ${opts.hub} (outbound reverse tunnel)`);
    if (directUrl) console.log(`  ➜ Direct:    ${directUrl}  (secret: ${opts.secret})`);
    console.log('');
  }

  return {
    name: opts.name,
    secret: opts.secret,
    directUrl,
    port: boundAddr && typeof boundAddr === 'object' ? boundAddr.port : null,
    dsh,
    async stop() {
      stopped = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      try {
        tunnelWs?.close();
      } catch {}
      if (directServer) {
        await new Promise((r) => directServer.close(r));
      }
      await dsh.stop();
    },
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const flags = parseFlags(process.argv.slice(2));
  const daemon = await startRemoteDaemon(flags);
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, async () => {
      await daemon.stop();
      process.exit(0);
    });
  }
}
