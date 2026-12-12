#!/usr/bin/env node
/**
 * Antigravity Remote Control Daemon (`antigravity daemon` / `bun run daemon`)
 *
 * Run this on any remote machine (VPS, GPU server, Colab, Mac mini, office PC) to expose
 * its real `@deepseek-ai/dsh` agent engine to your Antigravity Mission Control Hub:
 *
 *   Mode A — Outbound Reverse Tunnel to Hub (single-NAT):
 *     antigravity daemon --name gpu-box --hub http://<your-hub>:3000 --secret <hub-secret>
 *
 *   Mode B — Direct Daemon Server (for Tailscale / LAN / VPN / SSH port-forward):
 *     antigravity daemon --name gpu-box --host 0.0.0.0 --port 4100 --secret <daemon-secret>
 *
 *   Mode C — Thin Central Relay Server (double-NAT / cross-internet + P2P candidate exchange):
 *     antigravity daemon --name a17 --relay wss://<your-relay>:8787 --token <fleet-token>
 */

import crypto from 'node:crypto';
import http from 'node:http';
import os from 'node:os';
import { gzipSync } from 'node:zlib';
import WebSocket, { WebSocketServer } from 'ws';
import { collectMachineTelemetry, startLocalDshEngine } from './dsh-runner.mjs';
import {
  E2EE_SUITE,
  computeAuthProof,
  decryptEnvelope,
  deriveE2EESession,
  encryptEnvelope,
  encryptMetadata,
  generateEphemeralKeyPair,
  signEphemeralPub,
  verifyEphemeralPub,
} from './e2ee.mjs';
import { connectWebSocket } from './ws-connect.mjs';

function createTunneledWsManager(dsh) {
  // key: `${fromHubId || 'hub'}:${wsId}` -> { upstream, pending: Array<{data, isBinary}> }
  const sessions = new Map();

  function handleMessage(ctrlWs, msg) {
    const key = `${msg.fromHubId || 'hub'}:${msg.wsId}`;
    const routeExtra = msg.fromHubId ? { toHubId: msg.fromHubId } : {};

    if (msg.type === 'ws_open') {
      const wsOrigin = dsh.origin.replace(/^http/, 'ws');
      const targetUrl = `${wsOrigin}${msg.path || '/'}`;
      const headers = { origin: dsh.origin };
      if (dsh.cookie) headers.cookie = dsh.cookie;

      const gzipMux = msg.acceptGzip === true && msg.path === '/api/remote.mux';
      const upstream = new WebSocket(targetUrl, msg.protocols || undefined, { headers });
      const entry = { upstream, pending: [] };
      sessions.set(key, entry);

      upstream.on('open', () => {
        if (ctrlWs.readyState === WebSocket.OPEN) {
          ctrlWs.send(JSON.stringify({ type: 'ws_opened', wsId: msg.wsId, ...routeExtra }));
        }
        for (const item of entry.pending) {
          try {
            upstream.send(item.data, { binary: item.isBinary });
          } catch {}
        }
        entry.pending = [];
      });

      upstream.on('message', (data, isBinary) => {
        if (ctrlWs.readyState !== WebSocket.OPEN) return;
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
        // Compress individual snapshots before base64 and encryption. Bound synchronous
        // work and keep small live updates in their original order.
        const compressed = gzipMux && buf.length >= 2048 && buf.length <= 4 * 1024 * 1024
          ? gzipSync(buf, { level: 1 }) : null;
        const useGzip = compressed && compressed.length + 32 < buf.length;
        ctrlWs.send(
          JSON.stringify({
            type: 'ws_msg',
            ...(useGzip ? { encoding: 'gzip' } : {}),
            wsId: msg.wsId,
            ...routeExtra,
            isBinary: Boolean(isBinary),
            dataBase64: (useGzip ? compressed : buf).toString('base64'),
          }),
        );
      });

      upstream.on('close', (code, reason) => {
        sessions.delete(key);
        if (ctrlWs.readyState === WebSocket.OPEN) {
          ctrlWs.send(
            JSON.stringify({
              type: 'ws_close',
              wsId: msg.wsId,
              ...routeExtra,
              code: code || 1000,
              reason: reason ? reason.toString('utf8') : '',
            }),
          );
        }
      });

      upstream.on('error', (err) => {
        sessions.delete(key);
        if (ctrlWs.readyState === WebSocket.OPEN) {
          ctrlWs.send(
            JSON.stringify({
              type: 'ws_error',
              wsId: msg.wsId,
              ...routeExtra,
              error: String(err),
            }),
          );
        }
      });
      return true;
    }

    if (msg.type === 'ws_msg') {
      const entry = sessions.get(key);
      if (!entry) return true;
      const buf = Buffer.from(msg.dataBase64 || '', 'base64');
      const payload = msg.isBinary ? buf : buf.toString('utf8');
      if (entry.upstream.readyState === WebSocket.OPEN) {
        try {
          entry.upstream.send(payload, { binary: Boolean(msg.isBinary) });
        } catch {}
      } else if (entry.upstream.readyState === WebSocket.CONNECTING) {
        entry.pending.push({ data: payload, isBinary: Boolean(msg.isBinary) });
      }
      return true;
    }

    if (msg.type === 'ws_close') {
      const entry = sessions.get(key);
      if (entry) {
        sessions.delete(key);
        try {
          entry.upstream.close();
        } catch {}
      }
      return true;
    }

    return false;
  }

  function closeForHub(hubId) {
    const prefix = `${hubId}:`;
    for (const [key, entry] of sessions.entries()) {
      if (key.startsWith(prefix)) {
        sessions.delete(key);
        try {
          entry.upstream.close();
        } catch {}
      }
    }
  }

  function closeAll() {
    for (const entry of sessions.values()) {
      try {
        entry.upstream.close();
      } catch {}
    }
    sessions.clear();
  }

  return { handleMessage, closeForHub, closeAll };
}

function collectDirectCandidates(boundPort, secret) {
  if (!boundPort) return [];
  const candidates = [];
  const ifaces = os.networkInterfaces();
  for (const [iface, addrs] of Object.entries(ifaces)) {
    for (const addr of addrs || []) {
      if (addr.family !== 'IPv4' || addr.internal) continue;
      // Skip common virtual/docker/bridge interfaces when possible unless it's Tailscale (100.64.0.0/10)
      if (/^(docker|br-|veth|cvd-)/.test(iface)) continue;
      const isTailscale = addr.address.startsWith('100.');
      candidates.push({
        url: `http://${addr.address}:${boundPort}`,
        secret,
        iface,
        kind: isTailscale ? 'tailscale' : 'lan',
      });
    }
  }
  return candidates;
}

function parseFlags(argv) {
  const out = {
    name: os.hostname().toLowerCase().replace(/[^a-z0-9_-]/g, '-').slice(0, 28) || 'remote',
    hub: process.env.AGY_HUB_URL || '',
    relay: process.env.AGY_RELAY_URL || '',
    fleet: process.env.AGY_FLEET || 'default',
    token: process.env.AGY_RELAY_TOKEN || '',
    e2eeKey: process.env.AGY_E2EE_KEY || '',
    secret: process.env.AGY_SECRET || '',
    host: '127.0.0.1',
    port: 0,
    workspace: process.cwd(),
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--name' && argv[i + 1]) out.name = argv[++i];
    else if (a === '--hub' && argv[i + 1]) out.hub = argv[++i];
    else if (a === '--relay' && argv[i + 1]) out.relay = argv[++i];
    else if (a === '--fleet' && argv[i + 1]) out.fleet = argv[++i];
    else if (a === '--token' && argv[i + 1]) out.token = argv[++i];
    else if (a === '--e2ee-key' && argv[i + 1]) out.e2eeKey = argv[++i];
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
export async function handleTunneledHttpRequest(ws, dsh, msg) {
  const { reqId, fromHubId, method, path: reqPath, headers: inHeaders, bodyBase64 } = msg;
  const routeExtra = fromHubId ? { toHubId: fromHubId } : {};
  const targetUrl = `${dsh.origin}${reqPath}`;
  const reqHeaders = new Headers();
  const acceptsRelayGzip = Object.entries(inHeaders || {}).some(([key, value]) =>
    key.toLowerCase() === 'x-agy-accept-encoding' && value === 'gzip');

  for (const [k, v] of Object.entries(inHeaders || {})) {
    const low = k.toLowerCase();
    if (['host', 'connection', 'content-length', 'accept-encoding', 'cookie', 'origin', 'referer', 'x-agy-accept-encoding'].includes(low)) {
      continue;
    }
    if (typeof v === 'string') reqHeaders.set(k, v);
  }
  if (dsh.cookie) reqHeaders.set('cookie', dsh.cookie);
  reqHeaders.set('origin', dsh.origin);

  const ac = new AbortController();
  const bodyBuf = bodyBase64 ? Buffer.from(bodyBase64, 'base64') : undefined;
  // The encrypted transport returns a promise; a native ws socket signals
  // completion through a callback instead. Await either form to avoid queuing
  // an entire large response ahead of other requests.
  const send = (message) => {
    const data = JSON.stringify(message);
    if (ws instanceof WebSocket) {
      return new Promise((resolve, reject) => ws.send(data, error => error ? reject(error) : resolve()));
    }
    return ws.send(data);
  };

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
    // Only negotiated static assets and paged session history, never live SSE.
    const compress = acceptsRelayGzip && typeof CompressionStream === 'function' &&
      res.status === 200 && res.body && (
      (method === 'POST' && reqPath === '/api/session/page' &&
        /^application\/json\b/i.test(resHeaders['content-type'] || '')) ||
      (method === 'GET' && (/^\/assets\/[^?]+\.(?:js|css)(?:\?|$)/.test(reqPath) ||
        (/^\/plugins\/\?\?[^&]+\/client\.js&rev=[\w-]+$/.test(reqPath) &&
          /^(text|application)\/javascript\b/i.test(resHeaders['content-type'] || '')))));
    if (compress) resHeaders['x-agy-content-encoding'] = 'gzip';

    if (ws.readyState === WebSocket.OPEN) {
      await send({ type: 'res_head', reqId, ...routeExtra, status: res.status, headers: resHeaders });
    }

    if (res.body) {
      const reader = (compress ? res.body.pipeThrough(new CompressionStream('gzip')) : res.body).getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (ws.readyState !== WebSocket.OPEN) {
          ac.abort();
          break;
        }
        await send(
          {
            type: 'res_chunk',
            reqId,
            ...routeExtra,
            chunk: Buffer.from(value).toString('base64'),
          },
        );
      }
    }

    if (ws.readyState === WebSocket.OPEN) {
      await send({ type: 'res_end', reqId, ...routeExtra });
    }
  } catch (err) {
    if (ws.readyState === WebSocket.OPEN) {
      await send({ type: 'res_error', reqId, ...routeExtra, error: String(err) });
    }
  }
}

export async function startRemoteDaemon(rawOpts = {}) {
  const hasOutbound = Boolean(rawOpts.hub || rawOpts.relay);
  const opts = {
    name: rawOpts.name || os.hostname().toLowerCase().replace(/[^a-z0-9_-]/g, '-').slice(0, 28) || 'remote',
    hub: rawOpts.hub || '',
    relay: rawOpts.relay || '',
    fleet: rawOpts.fleet || 'default',
    token: rawOpts.token || rawOpts.secret || '',
    e2eeKey: rawOpts.e2eeKey || process.env.AGY_E2EE_KEY || '',
    allowPlaintextRelay: Boolean(rawOpts.allowPlaintextRelay),
    secret: rawOpts.secret || crypto.randomBytes(12).toString('hex'),
    host: rawOpts.host || (hasOutbound ? '127.0.0.1' : '0.0.0.0'),
    port: rawOpts.port ?? (hasOutbound ? 0 : 4100),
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
  let relayWs = null;
  let stopped = false;
  let reconnectTimer = null;
  let relayReconnectTimer = null;

  const directWss = new WebSocketServer({ noServer: true });
  const wsManager = createTunneledWsManager(dsh);

  // Mode B: Direct authenticated HTTP+SSE+WS proxy server (also enables P2P direct upgrade when paired with --relay)
  if (!hasOutbound || opts.port > 0) {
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

    directServer.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const providedSecret = req.headers['x-agy-secret'] || url.searchParams.get('secret') || '';
      if (opts.secret && providedSecret !== opts.secret) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      directWss.handleUpgrade(req, socket, head, (clientWs) => {
        const wsOrigin = dsh.origin.replace(/^http/, 'ws');
        const headers = { origin: dsh.origin };
        if (dsh.cookie) headers.cookie = dsh.cookie;
        const upstreamWs = new WebSocket(`${wsOrigin}${url.pathname}${url.search}`, { headers });
        const pending = [];

        upstreamWs.on('open', () => {
          for (const item of pending) upstreamWs.send(item.data, { binary: item.isBinary });
          pending.length = 0;
        });
        upstreamWs.on('message', (data, isBinary) => {
          if (clientWs.readyState === WebSocket.OPEN) {
            clientWs.send(isBinary ? data : data.toString('utf8'), { binary: isBinary });
          }
        });
        upstreamWs.on('close', () => {
          try { clientWs.close(); } catch {}
        });
        upstreamWs.on('error', () => {
          try { clientWs.close(); } catch {}
        });

        clientWs.on('message', (data, isBinary) => {
          const payload = isBinary ? data : data.toString('utf8');
          if (upstreamWs.readyState === WebSocket.OPEN) {
            upstreamWs.send(payload, { binary: isBinary });
          } else if (upstreamWs.readyState === WebSocket.CONNECTING) {
            pending.push({ data: payload, isBinary });
          }
        });
        clientWs.on('close', () => {
          try { upstreamWs.close(); } catch {}
        });
      });
    });

    await new Promise((resolve) => directServer.listen(opts.port, opts.host, resolve));
  }

  const boundAddr = directServer ? directServer.address() : null;
  const boundPort = boundAddr && typeof boundAddr === 'object' ? boundAddr.port : null;
  const directCandidates = boundPort ? collectDirectCandidates(boundPort, opts.secret) : [];

  // Mode A: Outbound Reverse Tunnel to Master Hub
  const connectTunnel = () => {
    if (!opts.hub || stopped) return;
    const hubUrl = new URL(opts.hub);
    const wsProto = hubUrl.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${wsProto}//${hubUrl.host}/api/hub/tunnel?name=${encodeURIComponent(opts.name)}&secret=${encodeURIComponent(opts.secret)}`;

    const ws = connectWebSocket(wsUrl);
    tunnelWs = ws;

    ws.on('open', () => {
      ws.send(
        JSON.stringify({
          type: 'hello',
          name: opts.name,
          telemetry,
          directCandidates,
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
        ws.send(JSON.stringify({ type: 'pong', ts: Date.now(), telemetry, directCandidates }));
      } else if (msg.type === 'http_req') {
        void handleTunneledHttpRequest(ws, dsh, msg);
      } else {
        wsManager.handleMessage(ws, msg);
      }
    });

    ws.on('close', () => {
      wsManager.closeAll();
      if (!stopped) {
        reconnectTimer = setTimeout(connectTunnel, 3000);
      }
    });
    ws.on('error', () => {
      // handled by close reconnect
    });
  };

  // Mode C: Outbound WSS connection to Thin Central Control & Relay Server (Challenge-Response + E2EE)
  const e2eeSecret = opts.e2eeKey || opts.token;
  const connectRelay = () => {
    if (!opts.relay || stopped) return;
    const relayParsed = new URL(opts.relay);
    const wsProto =
      relayParsed.protocol === 'https:' || relayParsed.protocol === 'wss:' ? 'wss:' : 'ws:';
    // Never place plaintext token in the URL; authenticate via HMAC-SHA256 challenge-response
    const wsUrl =
      `${wsProto}//${relayParsed.host}/ws/relay` +
      `?role=daemon&fleet=${encodeURIComponent(opts.fleet)}` +
      `&name=${encodeURIComponent(opts.name)}` +
      `&auth=challenge`;

    const ws = connectWebSocket(wsUrl);
    relayWs = ws;

    let assignedNodeId = opts.name.toLowerCase().replace(/[^a-z0-9_-]/g, '-').replace(/-+/g, '-').slice(0, 32) || 'daemon';
    let ephKeyPair = null;
    let cachedE2eeMeta = null;
    // fromHubId -> { session, transport }
    const hubE2eeSessions = new Map();

    const createEncryptedTransport = (fromHubId, session) => ({
      get readyState() {
        return ws.readyState;
      },
      send(jsonStr) {
        let innerObj;
        try {
          innerObj = JSON.parse(jsonStr);
        } catch {
          return;
        }
        const { toHubId: _drop, ...cleanInner } = innerObj;
        const next = session.sendChain
          .then(async () => {
            if (ws.readyState !== WebSocket.OPEN) return;
            const env = await encryptEnvelope(session, 'd2h', cleanInner);
            await new Promise((resolve, reject) => {
              ws.send(JSON.stringify({ type: 'e2ee', toHubId: fromHubId, ...env }), (error) => {
                if (error) reject(error);
                else resolve();
              });
            });
          });
        // HTTP streams await this promise before reading the next chunk. This
        // bounds the queue and lets other requests enqueue their response heads.
        session.sendChain = next.catch(() => {});
        return session.sendChain;
      },
    });

    const announceHello = async () => {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (e2eeSecret) {
        ephKeyPair = await generateEphemeralKeyPair();
        const e2eeAuth = await signEphemeralPub(e2eeSecret, 'daemon', {
          fleet: opts.fleet,
          peerId: assignedNodeId,
          pubB64: ephKeyPair.pubB64,
        });
        cachedE2eeMeta = await encryptMetadata(e2eeSecret, opts.fleet, assignedNodeId, {
          telemetry,
          directCandidates,
        });
        ws.send(
          JSON.stringify({
            type: 'hello',
            name: opts.name,
            e2eeSuite: E2EE_SUITE,
            e2eePub: ephKeyPair.pubB64,
            e2eeAuth,
            e2eeMeta: cachedE2eeMeta,
            capabilities: {
              engine: '@deepseek-ai/dsh',
              p2pDirectProbe: directCandidates.length > 0,
              relayHttpStream: true,
              relayWebSocket: true,
              e2ee: E2EE_SUITE,
            },
          }),
        );
      } else {
        ws.send(
          JSON.stringify({
            type: 'hello',
            name: opts.name,
            telemetry,
            directCandidates,
            capabilities: {
              engine: '@deepseek-ai/dsh',
              p2pDirectProbe: directCandidates.length > 0,
              relayHttpStream: true,
              relayWebSocket: true,
            },
          }),
        );
      }
      if (!rawOpts.quiet) {
        console.log(
          `  ✓ Connected to relay "${opts.relay}" (fleet: ${opts.fleet}, node: ${assignedNodeId}${e2eeSecret ? `, E2EE: ${E2EE_SUITE}` : ''})`,
        );
      }
    };

    const getOrEstablishHubSession = async (fromHubId, hubPub, hubAuth) => {
      if (!e2eeSecret || !ephKeyPair) throw new Error('Daemon E2EE not initialized');
      const existing = hubE2eeSessions.get(fromHubId);
      if (existing && (!hubPub || existing.session.hubPubB64 === hubPub)) {
        return existing;
      }
      if (!hubPub || !hubAuth) {
        throw new Error(`Missing hub E2EE key handshake for ${fromHubId}`);
      }
      const valid = await verifyEphemeralPub(
        e2eeSecret,
        'hub',
        { fleet: opts.fleet, peerId: fromHubId, pubB64: hubPub },
        hubAuth,
      );
      if (!valid) {
        throw new Error(`E2EE hub key authentication failed for ${fromHubId}`);
      }
      const session = await deriveE2EESession({
        secret: e2eeSecret,
        myPrivateKey: ephKeyPair.privateKey,
        peerPubB64: hubPub,
        hubPubB64: hubPub,
        daemonPubB64: ephKeyPair.pubB64,
        fleet: opts.fleet,
        hubId: fromHubId,
        nodeId: assignedNodeId,
      });
      const entry = { session, transport: createEncryptedTransport(fromHubId, session) };
      hubE2eeSessions.set(fromHubId, entry);
      return entry;
    };

    // Per-hub inbound processing chains to preserve strict E2EE sequence ordering
    const hubRecvChains = new Map();

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString('utf8'));
      } catch {
        return;
      }

      if (msg.type === 'auth_challenge' && msg.nonce) {
        void computeAuthProof(opts.token, {
          nonce: msg.nonce,
          role: 'daemon',
          fleet: opts.fleet,
          name: opts.name,
        }).then((proof) => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'auth_response', proof }));
          }
        });
        return;
      }

      if (msg.type === 'welcome') {
        if (msg.nodeId) assignedNodeId = msg.nodeId;
        void announceHello();
        return;
      }

      if (msg.type === 'hub_closed' && msg.hubId) {
        hubE2eeSessions.delete(msg.hubId);
        hubRecvChains.delete(msg.hubId);
        wsManager.closeForHub(msg.hubId);
        return;
      }

      if (msg.type === 'ping') {
        if (e2eeSecret && cachedE2eeMeta) {
          ws.send(JSON.stringify({ type: 'pong', ts: Date.now(), e2eeMeta: cachedE2eeMeta }));
        } else {
          ws.send(JSON.stringify({ type: 'pong', ts: Date.now(), telemetry, directCandidates }));
        }
        return;
      }

      if (msg.type === 'e2ee' && msg.fromHubId) {
        const fromHubId = msg.fromHubId;
        const prev = hubRecvChains.get(fromHubId) || Promise.resolve();
        const next = prev
          .then(async () => {
            const { session, transport } = await getOrEstablishHubSession(
              fromHubId,
              msg.hubPub,
              msg.hubAuth,
            );
            const inner = await decryptEnvelope(session, 'h2d', msg);
            if (inner.type === 'relay_req') {
              void handleTunneledHttpRequest(transport, dsh, { ...inner, fromHubId });
            } else {
              wsManager.handleMessage(transport, { ...inner, fromHubId });
            }
          })
          .catch(() => {
            // Drop invalid/unauthenticated/replayed E2EE frames silently
          });
        hubRecvChains.set(fromHubId, next);
        return;
      }

      if (msg.type === 'p2p_signal' && msg.fromHubId) {
        if (!e2eeSecret) {
          ws.send(
            JSON.stringify({
              type: 'p2p_signal',
              toHubId: msg.fromHubId,
              signal: { type: 'candidates', directCandidates },
            }),
          );
        }
        return;
      }

      // Reject unencrypted relay traffic whenever E2EE is active (prevents downgrade attacks)
      if (e2eeSecret && !opts.allowPlaintextRelay) {
        if (msg.type === 'relay_req' && msg.fromHubId && msg.reqId) {
          ws.send(
            JSON.stringify({
              type: 'res_error',
              toHubId: msg.fromHubId,
              reqId: msg.reqId,
              error: 'E2EE required by daemon; please upgrade client',
            }),
          );
        } else if (msg.type === 'ws_open' && msg.fromHubId && msg.wsId) {
          ws.send(
            JSON.stringify({
              type: 'ws_error',
              toHubId: msg.fromHubId,
              wsId: msg.wsId,
              error: 'E2EE required by daemon; please upgrade client',
            }),
          );
        }
        return;
      }

      if (msg.type === 'relay_req') {
        void handleTunneledHttpRequest(ws, dsh, msg);
      } else {
        wsManager.handleMessage(ws, msg);
      }
    });

    ws.on('close', () => {
      hubE2eeSessions.clear();
      hubRecvChains.clear();
      wsManager.closeAll();
      if (!stopped) {
        relayReconnectTimer = setTimeout(connectRelay, 3000);
      }
    });
    ws.on('error', () => {
      // handled by close reconnect
    });
  };

  if (opts.hub) connectTunnel();
  if (opts.relay) connectRelay();

  const directUrl = boundPort ? `http://${opts.host === '0.0.0.0' ? '127.0.0.1' : opts.host}:${boundPort}` : null;

  if (!rawOpts.quiet) {
    console.log('');
    console.log(`  ✦ Antigravity Remote Control Daemon [${opts.name}]`);
    console.log(`  ➜ Host:      ${telemetry.hostname} (${telemetry.platform}/${telemetry.arch}, ${telemetry.cpus} vCPU, ${telemetry.totalMemGB}GB)`);
    console.log(`  ➜ Workspace: ${telemetry.workspace}`);
    console.log(`  ➜ Engine:    ${dsh.origin} (@deepseek-ai/dsh)`);
    if (opts.relay) console.log(`  ➜ Relay:     ${opts.relay} (fleet: ${opts.fleet}, outbound WSS${e2eeSecret ? `, E2EE: ${E2EE_SUITE}` : ''})`);
    if (opts.hub) console.log(`  ➜ Tunnel:    ${opts.hub} (outbound reverse tunnel)`);
    if (directUrl) console.log(`  ➜ Direct:    ${directUrl}  (secret: ${opts.secret})`);
    console.log('');
  }

  return {
    name: opts.name,
    secret: opts.secret,
    directUrl,
    directCandidates,
    port: boundPort,
    dsh,
    async stop() {
      stopped = true;
      wsManager.closeAll();
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (relayReconnectTimer) clearTimeout(relayReconnectTimer);
      try {
        tunnelWs?.close();
      } catch {}
      try {
        relayWs?.close();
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
