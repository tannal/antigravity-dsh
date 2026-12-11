#!/usr/bin/env node
/**
 * Antigravity Mission Control Hub (`bun start` / `antigravity`)
 *
 * Unifies:
 *   1. Local `@deepseek-ai/dsh` node (`/nodes/local/`)
 *   2. Remote Daemons connected via Outbound WebSocket Reverse Tunnel (`/api/hub/tunnel`)
 *      — works behind NAT, firewalls, and Google Colab with zero public IP needed!
 *   3. Direct Remote Daemons (Tailscale / LAN / SSH port-forward) added via UI or API
 *   4. Local Append-Only Fleet Cache (`$AGY_HOME/cache/nodes/*.json`) for offline resilience
 *   5. Multi-Machine Antigravity Mission Control UI at `http://127.0.0.1:3000/`
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket, { WebSocketServer } from 'ws';
import { collectMachineTelemetry, startLocalDshEngine } from './dsh-runner.mjs';
import {
  E2EE_SUITE,
  computeAuthProof,
  decryptEnvelope,
  decryptMetadata,
  deriveE2EESession,
  encryptEnvelope,
  generateEphemeralKeyPair,
  signEphemeralPub,
  verifyEphemeralPub,
} from './e2ee.mjs';
import { connectWebSocket } from './ws-connect.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HUB_UI_PATH = path.join(__dirname, 'hub-ui.html');

function safeNodeId(raw) {
  return String(raw || 'node')
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '-')
    .replace(/-+/g, '-')
    .slice(0, 32) || 'node';
}

export async function startMissionControlHub(opts = {}) {
  const host = opts.host || process.env.HOST || '127.0.0.1';
  const port = opts.port ?? Number(process.env.PORT ?? 3000);
  const agyHome = opts.agyHome || process.env.AGY_HOME || process.env.DSH_HOME || path.join(os.homedir(), '.antigravity-dsh');
  const workspaceDir = opts.workspaceDir || process.cwd();
  const cacheDir = path.join(agyHome, 'cache', 'nodes');
  const fleetFile = path.join(agyHome, 'fleet.json');
  const secretFile = path.join(agyHome, 'hub-secret.txt');
  const relayFile = path.join(agyHome, 'relay.json');

  fs.mkdirSync(cacheDir, { recursive: true });

  // Relay configuration (CLI flags > env vars > persisted relay.json)
  let relayCfg = {
    url: opts.relay || process.env.AGY_RELAY_URL || '',
    fleet: opts.fleet || process.env.AGY_FLEET || 'default',
    token: opts.relayToken || opts.token || process.env.AGY_RELAY_TOKEN || '',
    e2eeKey: opts.e2eeKey || process.env.AGY_E2EE_KEY || '',
  };
  if (!relayCfg.url && fs.existsSync(relayFile)) {
    try {
      const savedRelay = JSON.parse(fs.readFileSync(relayFile, 'utf8'));
      if (savedRelay?.url) {
        relayCfg = {
          url: String(savedRelay.url),
          fleet: String(savedRelay.fleet || 'default'),
          token: String(savedRelay.token || ''),
          e2eeKey: String(savedRelay.e2eeKey || ''),
        };
      }
    } catch {
      // ignore corrupted relay config
    }
  }

  // Stable pairing secret (overrideable via AGY_HUB_SECRET)
  let hubSecret = opts.secret || process.env.AGY_HUB_SECRET || '';
  if (!hubSecret) {
    if (fs.existsSync(secretFile)) {
      hubSecret = fs.readFileSync(secretFile, 'utf8').trim();
    } else {
      hubSecret = `agy_${crypto.randomBytes(12).toString('hex')}`;
      fs.writeFileSync(secretFile, hubSecret, { encoding: 'utf8', mode: 0o600 });
    }
  }

  // Start local real @deepseek-ai/dsh engine
  const localDsh = await startLocalDshEngine({
    dshHome: agyHome,
    workspaceDir,
    trustedHosts: ['127.0.0.1', 'localhost', `${host}:${port}`, `localhost:${port}`, `127.0.0.1:${port}`],
  });

  const nodes = new Map();
  const sseClients = new Set();

  // Register local machine node
  nodes.set('local', {
    id: 'local',
    name: 'Local',
    kind: 'local',
    online: true,
    origin: localDsh.origin,
    cookie: localDsh.cookie,
    telemetry: collectMachineTelemetry(workspaceDir),
    lastSeenAt: new Date().toISOString(),
  });

  // Load persisted direct remote nodes + offline cached tunnel nodes
  if (fs.existsSync(fleetFile)) {
    try {
      const saved = JSON.parse(fs.readFileSync(fleetFile, 'utf8'));
      for (const item of saved.nodes || []) {
        if (!item?.id || item.id === 'local') continue;
        nodes.set(item.id, {
          id: item.id,
          name: item.name || item.id,
          kind: item.kind || 'direct',
          online: false,
          url: item.url || '',
          secret: item.secret || '',
          telemetry: item.telemetry || {},
          lastSeenAt: item.lastSeenAt || null,
        });
      }
    } catch {
      // ignore corrupted fleet file
    }
  }

  const persistFleet = () => {
    const serialized = [...nodes.values()]
      .filter((n) => n.id !== 'local')
      .map((n) => ({
        id: n.id,
        name: n.name,
        kind: n.kind,
        url: n.url || '',
        secret: n.secret || '',
        telemetry: n.telemetry || {},
        lastSeenAt: n.lastSeenAt,
      }));
    fs.writeFileSync(fleetFile, JSON.stringify({ nodes: serialized }, null, 2), 'utf8');
  };

  const writeNodeCache = (node) => {
    try {
      const cachePath = path.join(cacheDir, `${node.id}.json`);
      fs.writeFileSync(
        cachePath,
        JSON.stringify(
          {
            id: node.id,
            name: node.name,
            kind: node.kind,
            online: node.online,
            telemetry: node.telemetry,
            lastSeenAt: node.lastSeenAt,
            cachedAt: new Date().toISOString(),
          },
          null,
          2,
        ),
        'utf8',
      );
    } catch {
      // best effort
    }
  };

  const getFleetSnapshot = (boundPort) => ({
    hub: {
      url: `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${boundPort}`,
      secret: hubSecret,
      agyHome,
    },
    relay: {
      url: relayCfg.url || '',
      fleet: relayCfg.fleet || 'default',
      connected: relayState.connected,
      hubId: relayState.hubId || null,
      e2ee: Boolean(relayCfg.e2eeKey || relayCfg.token),
      e2eeSuite: E2EE_SUITE,
    },
    nodes: [...nodes.values()].map((n) => ({
      id: n.id,
      name: n.name,
      kind: n.kind,
      transport: n.transport || n.kind,
      e2ee: Boolean(n.e2eeVerified),
      online: n.online,
      url: n.url || undefined,
      telemetry: n.telemetry || {},
      lastSeenAt: n.lastSeenAt,
    })),
  });

  let actualPort = port;
  const broadcastFleet = () => {
    const msg = `event: fleet\ndata: ${JSON.stringify(getFleetSnapshot(actualPort))}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(msg);
      } catch {
        sseClients.delete(res);
      }
    }
  };

  // Active tunnel connections: nodeId -> { ws, inflight: Map<reqId, ServerResponse>, wsClients: Map<wsId, WebSocket> }
  const tunnels = new Map();

  // Outbound connection to Thin Central Control & Relay Server (Tailscale DERP / RustDesk style)
  const relayState = {
    ws: null,
    connected: false,
    hubId: null,
    stopped: false,
    reconnectTimer: null,
    inflight: new Map(), // reqId -> ServerResponse
    wsClients: new Map(), // wsId -> browser WebSocket
    ephKeyPair: null,
    hubAuth: '',
    e2eeReady: Promise.resolve(),
    e2eeSessions: new Map(), // nodeId -> Promise<E2EESession>
  };

  const getRelayE2eeSecret = () => relayCfg.e2eeKey || relayCfg.token || '';

  function getOrCreateNodeE2eeSession(nodeId) {
    const node = nodes.get(nodeId);
    const secret = getRelayE2eeSecret();
    if (!node || !node.e2eePub || !secret) return null;

    const existing = relayState.e2eeSessions.get(nodeId);
    if (existing && existing.daemonPubB64 === node.e2eePub) {
      return existing.promise;
    }

    const promise = (async () => {
      await relayState.e2eeReady;
      if (!relayState.ephKeyPair || !relayState.hubId) {
        throw new Error('Hub E2EE keypair not ready');
      }
      const ok = await verifyEphemeralPub(
        secret,
        'daemon',
        { fleet: relayCfg.fleet || 'default', peerId: nodeId, pubB64: node.e2eePub },
        node.e2eeAuth,
      );
      if (!ok) {
        throw new Error(`E2EE daemon key authentication failed for "${nodeId}"`);
      }
      return deriveE2EESession({
        secret,
        myPrivateKey: relayState.ephKeyPair.privateKey,
        peerPubB64: node.e2eePub,
        hubPubB64: relayState.ephKeyPair.pubB64,
        daemonPubB64: node.e2eePub,
        fleet: relayCfg.fleet || 'default',
        hubId: relayState.hubId,
        nodeId,
      });
    })();

    relayState.e2eeSessions.set(nodeId, { daemonPubB64: node.e2eePub, promise });
    return promise;
  }

  function sendRelayToNode(nodeId, innerObj) {
    if (!relayState.ws || relayState.ws.readyState !== 1) {
      return Promise.reject(new Error('Central Relay is offline'));
    }
    const ws = relayState.ws;
    const node = nodes.get(nodeId);
    const sessionPromise = getOrCreateNodeE2eeSession(nodeId);
    if (sessionPromise) {
      return sessionPromise.then((session) => {
        const next = session.sendChain.then(async () => {
          if (relayState.ws !== ws || ws.readyState !== 1) return;
          const env = await encryptEnvelope(session, 'h2d', innerObj);
          const outer = {
            type: 'e2ee',
            targetNodeId: nodeId,
            ...env,
          };
          if (!session.announcedPub) {
            outer.hubPub = relayState.ephKeyPair.pubB64;
            outer.hubAuth = relayState.hubAuth;
            session.announcedPub = true;
          }
          ws.send(JSON.stringify(outer));
        });
        session.sendChain = next.catch(() => {});
        return next;
      });
    }

    if (relayCfg.e2eeKey && !node?.e2eePub) {
      return Promise.reject(new Error(`Node "${nodeId}" does not support E2EE`));
    }

    ws.send(JSON.stringify({ ...innerObj, targetNodeId: nodeId }));
    return Promise.resolve();
  }

  async function probeP2PDirect(node) {
    if (!Array.isArray(node.directCandidates) || node.directCandidates.length === 0) return;
    for (const cand of node.directCandidates) {
      if (!cand?.url) continue;
      try {
        const res = await fetch(`${cand.url}/_agy/info`, {
          headers: cand.secret ? { 'x-agy-secret': cand.secret } : {},
          signal: AbortSignal.timeout(1500),
        });
        if (res.ok) {
          node.p2pDirect = { url: cand.url, secret: cand.secret || '', kind: cand.kind || 'lan' };
          node.transport = 'p2p-direct';
          broadcastFleet();
          return;
        }
      } catch {
        // candidate unreachable from this network; try next or stay on relay
      }
    }
    node.p2pDirect = null;
    if (node.kind === 'relay') node.transport = 'relay';
  }

  async function syncRelayDaemons(daemons) {
    const seenIds = new Set();
    const secret = getRelayE2eeSecret();
    const fleetName = relayCfg.fleet || 'default';

    for (const d of daemons || []) {
      const id = safeNodeId(d.id || d.name);
      if (id === 'local') continue;
      seenIds.add(id);
      const prev = nodes.get(id);

      let decryptedMeta = null;
      if (d.e2eeMeta && secret) {
        try {
          decryptedMeta = await decryptMetadata(secret, fleetName, id, d.e2eeMeta);
        } catch {
          decryptedMeta = null;
        }
      }

      let e2eeVerified = false;
      if (d.e2eePub && d.e2eeAuth && secret) {
        try {
          e2eeVerified = await verifyEphemeralPub(
            secret,
            'daemon',
            { fleet: fleetName, peerId: id, pubB64: d.e2eePub },
            d.e2eeAuth,
          );
        } catch {
          e2eeVerified = false;
        }
      }

      // If daemon rotated its ephemeral key (reconnected), drop stale E2EE session
      const cached = relayState.e2eeSessions.get(id);
      if (cached && cached.daemonPubB64 !== d.e2eePub) {
        relayState.e2eeSessions.delete(id);
      }

      const telemetry = decryptedMeta?.telemetry || d.telemetry || prev?.telemetry || {};
      const directCandidates = Array.isArray(decryptedMeta?.directCandidates)
        ? decryptedMeta.directCandidates
        : d.directCandidates || [];

      const node = {
        id,
        name: d.name || id,
        kind: 'relay',
        transport: prev?.p2pDirect ? 'p2p-direct' : 'relay',
        online: true,
        telemetry,
        directCandidates,
        e2eePub: d.e2eePub || '',
        e2eeAuth: d.e2eeAuth || '',
        e2eeSuite: d.e2eeSuite || '',
        e2eeVerified,
        p2pDirect: prev?.p2pDirect || null,
        observedIp: d.observedIp || null,
        lastSeenAt: d.lastSeenAt || new Date().toISOString(),
      };
      nodes.set(id, node);
      writeNodeCache(node);
      if (node.directCandidates.length > 0 && !node.p2pDirect) {
        void probeP2PDirect(node);
      }
    }

    for (const [id, node] of nodes.entries()) {
      if (node.kind === 'relay' && !seenIds.has(id)) {
        node.online = false;
        node.p2pDirect = null;
        node.transport = 'relay';
        relayState.e2eeSessions.delete(id);
        writeNodeCache(node);
      }
    }
    persistFleet();
    broadcastFleet();
  }

  function disconnectRelay() {
    if (relayState.reconnectTimer) {
      clearTimeout(relayState.reconnectTimer);
      relayState.reconnectTimer = null;
    }
    if (relayState.ws) {
      try {
        relayState.ws.close();
      } catch {}
      relayState.ws = null;
    }
    relayState.connected = false;
    relayState.hubId = null;
    relayState.ephKeyPair = null;
    relayState.hubAuth = '';
    relayState.e2eeSessions.clear();
    for (const res of relayState.inflight.values()) {
      try {
        res.end();
      } catch {}
    }
    relayState.inflight.clear();
    for (const cws of relayState.wsClients.values()) {
      try {
        cws.close();
      } catch {}
    }
    relayState.wsClients.clear();
  }

  function connectRelay() {
    if (!relayCfg.url || relayState.stopped) return;
    disconnectRelay();

    const hubName = os.hostname();
    const fleetName = relayCfg.fleet || 'default';
    let wsUrl;
    try {
      const parsed = new URL(relayCfg.url);
      const wsProto = parsed.protocol === 'https:' || parsed.protocol === 'wss:' ? 'wss:' : 'ws:';
      // Challenge-response auth: never place plaintext token in the URL
      wsUrl =
        `${wsProto}//${parsed.host}/ws/relay` +
        `?role=hub&fleet=${encodeURIComponent(fleetName)}` +
        `&name=${encodeURIComponent(hubName)}` +
        `&auth=challenge`;
    } catch {
      return;
    }

    const ws = connectWebSocket(wsUrl);
    relayState.ws = ws;

    const handleRelayInnerMessage = (msg) => {
      // Multiplexed WebSocket responses from Daemon via Relay -> Browser
      if (msg.wsId && (msg.type === 'ws_msg' || msg.type === 'ws_close' || msg.type === 'ws_error' || msg.type === 'ws_opened')) {
        const clientWs = relayState.wsClients.get(msg.wsId);
        if (!clientWs) return;
        if (msg.type === 'ws_msg' && clientWs.readyState === WebSocket.OPEN) {
          const buf = Buffer.from(msg.dataBase64 || '', 'base64');
          clientWs.send(msg.isBinary ? buf : buf.toString('utf8'), { binary: Boolean(msg.isBinary) });
        } else if (msg.type === 'ws_close' || msg.type === 'ws_error') {
          relayState.wsClients.delete(msg.wsId);
          try {
            clientWs.close();
          } catch {}
        }
        return;
      }

      const targetRes = relayState.inflight.get(msg.reqId);
      if (!targetRes) return;
      if (msg.type === 'res_head') {
        if (!targetRes.headersSent) {
          targetRes.writeHead(msg.status || 200, msg.headers || {});
        }
      } else if (msg.type === 'res_chunk') {
        targetRes.write(Buffer.from(msg.chunk, 'base64'));
      } else if (msg.type === 'res_end') {
        targetRes.end();
        relayState.inflight.delete(msg.reqId);
      } else if (msg.type === 'res_error') {
        if (!targetRes.headersSent) {
          targetRes.writeHead(502, { 'Content-Type': 'application/json' });
          targetRes.end(JSON.stringify({ error: msg.error }));
        } else {
          targetRes.end();
        }
        relayState.inflight.delete(msg.reqId);
      }
    };

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString('utf8'));
      } catch {
        return;
      }

      if (msg.type === 'auth_challenge' && msg.nonce) {
        void computeAuthProof(relayCfg.token || '', {
          nonce: msg.nonce,
          role: 'hub',
          fleet: fleetName,
          name: hubName,
        }).then((proof) => {
          if (relayState.ws === ws && ws.readyState === 1) {
            ws.send(JSON.stringify({ type: 'auth_response', proof }));
          }
        });
        return;
      }

      if (msg.type === 'welcome') {
        relayState.connected = true;
        relayState.hubId = msg.hubId || null;
        const secret = getRelayE2eeSecret();
        relayState.e2eeReady = (async () => {
          if (secret && relayState.hubId) {
            const pair = await generateEphemeralKeyPair();
            const auth = await signEphemeralPub(secret, 'hub', {
              fleet: fleetName,
              peerId: relayState.hubId,
              pubB64: pair.pubB64,
            });
            if (relayState.ws === ws) {
              relayState.ephKeyPair = pair;
              relayState.hubAuth = auth;
            }
          }
        })();
        if (!opts.quiet) {
          console.log(
            `  ✓ Connected to Central Relay "${relayCfg.url}" (fleet: ${fleetName}${secret ? `, E2EE: ${E2EE_SUITE}` : ''})`,
          );
        }
        void syncRelayDaemons(msg.daemons || []);
        return;
      }
      if (msg.type === 'fleet_peers') {
        void syncRelayDaemons(msg.daemons || []);
        return;
      }

      if (msg.type === 'e2ee' && msg.fromNodeId) {
        const sessionPromise = getOrCreateNodeE2eeSession(msg.fromNodeId);
        if (!sessionPromise) return;
        void sessionPromise
          .then((session) => {
            session.recvChain = session.recvChain
              .then(async () => {
                const inner = await decryptEnvelope(session, 'd2h', msg);
                handleRelayInnerMessage(inner);
              })
              .catch(() => {});
          })
          .catch(() => {});
        return;
      }

      handleRelayInnerMessage(msg);
    });

    ws.on('close', () => {
      if (relayState.ws !== ws) return;
      relayState.connected = false;
      relayState.hubId = null;
      relayState.ephKeyPair = null;
      relayState.hubAuth = '';
      relayState.e2eeSessions.clear();
      for (const res of relayState.inflight.values()) {
        try {
          res.end();
        } catch {}
      }
      relayState.inflight.clear();
      for (const cws of relayState.wsClients.values()) {
        try {
          cws.close();
        } catch {}
      }
      relayState.wsClients.clear();
      for (const node of nodes.values()) {
        if (node.kind === 'relay') {
          node.online = false;
          node.p2pDirect = null;
          node.transport = 'relay';
        }
      }
      broadcastFleet();
      if (!relayState.stopped && relayCfg.url) {
        relayState.reconnectTimer = setTimeout(connectRelay, 3000);
      }
    });

    ws.on('error', () => {
      // handled by close reconnect
    });
  }

  async function proxyHttpOverRelay(req, res, nodeId, strippedPath) {
    if (!relayState.ws || relayState.ws.readyState !== 1) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: `Central Relay is offline; cannot reach "${nodeId}".` }));
      return;
    }

    const chunks = [];
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      for await (const c of req) chunks.push(c);
    }
    const bodyBase64 = chunks.length ? Buffer.concat(chunks).toString('base64') : '';
    const reqId = `rr_${crypto.randomBytes(6).toString('hex')}`;
    relayState.inflight.set(reqId, res);

    req.on('close', () => {
      relayState.inflight.delete(reqId);
    });

    try {
      await sendRelayToNode(nodeId, {
        type: 'relay_req',
        reqId,
        method: req.method,
        path: strippedPath,
        headers: req.headers,
        bodyBase64,
      });
    } catch (err) {
      relayState.inflight.delete(reqId);
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: String(err) }));
      }
    }
  }

  async function proxyHttpToUpstream(req, res, targetBase, extraHeaders, strippedPath) {
    const chunks = [];
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      for await (const c of req) chunks.push(c);
    }
    const body = chunks.length ? Buffer.concat(chunks) : undefined;

    const fwd = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      const low = k.toLowerCase();
      if (['host', 'connection', 'content-length', 'accept-encoding', 'cookie', 'origin', 'referer'].includes(low)) {
        continue;
      }
      if (typeof v === 'string') fwd.set(k, v);
    }
    for (const [k, v] of Object.entries(extraHeaders || {})) {
      if (v) fwd.set(k, v);
    }

    try {
      const upstream = await fetch(`${targetBase}${strippedPath}`, {
        method: req.method,
        headers: fwd,
        body,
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
        req.on('close', () => reader.cancel().catch(() => {}));
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          res.write(Buffer.from(value));
        }
      }
      res.end();
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `Node proxy error: ${err}` }));
      } else {
        res.end();
      }
    }
  }

  async function proxyHttpOverTunnel(req, res, nodeId, strippedPath) {
    const tun = tunnels.get(nodeId);
    if (!tun || tun.ws.readyState !== 1) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: `Remote node "${nodeId}" tunnel is offline.` }));
      return;
    }

    const chunks = [];
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      for await (const c of req) chunks.push(c);
    }
    const bodyBase64 = chunks.length ? Buffer.concat(chunks).toString('base64') : '';
    const reqId = `r_${crypto.randomBytes(6).toString('hex')}`;
    tun.inflight.set(reqId, res);

    req.on('close', () => {
      tun.inflight.delete(reqId);
    });

    tun.ws.send(
      JSON.stringify({
        type: 'http_req',
        reqId,
        method: req.method,
        path: strippedPath,
        headers: req.headers,
        bodyBase64,
      }),
    );
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://127.0.0.1:${actualPort}`);
    const pathname = url.pathname;

    // 1. Antigravity Mission Control Shell UI
    if (req.method === 'GET' && pathname === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(fs.readFileSync(HUB_UI_PATH));
      return;
    }

    // 2. Hub Fleet API
    if (req.method === 'GET' && pathname === '/api/hub/fleet') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(getFleetSnapshot(actualPort)));
      return;
    }

    if (req.method === 'GET' && pathname === '/api/hub/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write(`event: fleet\ndata: ${JSON.stringify(getFleetSnapshot(actualPort))}\n\n`);
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }

    if (req.method === 'POST' && pathname === '/api/hub/relay') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      relayCfg = {
        url: String(body.url || '').trim().replace(/\/$/, ''),
        fleet: String(body.fleet || 'default').trim() || 'default',
        token: String(body.token || '').trim(),
        e2eeKey: String(body.e2eeKey || '').trim(),
      };
      if (relayCfg.url) {
        fs.writeFileSync(relayFile, JSON.stringify(relayCfg, null, 2), { encoding: 'utf8', mode: 0o600 });
        connectRelay();
      } else {
        disconnectRelay();
        try {
          fs.unlinkSync(relayFile);
        } catch {}
        broadcastFleet();
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, relay: { url: relayCfg.url, fleet: relayCfg.fleet } }));
      return;
    }

    if (req.method === 'POST' && pathname === '/api/hub/nodes') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      const rawUrl = String(body.url || '').replace(/\/$/, '');
      const secret = String(body.secret || '');
      if (!rawUrl) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'url is required' }));
        return;
      }

      let telemetry = {};
      let online = false;
      let detectedName = body.name || '';
      try {
        const probe = await fetch(`${rawUrl}/_agy/info`, {
          headers: secret ? { 'x-agy-secret': secret } : {},
          signal: AbortSignal.timeout(5000),
        });
        if (probe.ok) {
          const info = await probe.json();
          online = true;
          telemetry = info;
          if (!detectedName && info.name) detectedName = info.name;
        }
      } catch {
        // allow registering offline node
      }

      const id = safeNodeId(detectedName || new URL(rawUrl).hostname);
      const node = {
        id,
        name: detectedName || id,
        kind: 'direct',
        online,
        url: rawUrl,
        secret,
        telemetry,
        lastSeenAt: online ? new Date().toISOString() : null,
      };
      nodes.set(id, node);
      writeNodeCache(node);
      persistFleet();
      broadcastFleet();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, node: { id: node.id, name: node.name, online: node.online } }));
      return;
    }

    if (req.method === 'DELETE' && pathname.startsWith('/api/hub/nodes/')) {
      const id = decodeURIComponent(pathname.slice('/api/hub/nodes/'.length));
      if (id === 'local') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Cannot remove local node' }));
        return;
      }
      const tun = tunnels.get(id);
      if (tun) {
        try {
          tun.ws.close();
        } catch {}
        tunnels.delete(id);
      }
      nodes.delete(id);
      persistFleet();
      broadcastFleet();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    // 3. Prefix-stripping Multi-Machine Node Proxy: /nodes/<nodeId>/...
    //    Also falls back via Referer header if an embedded client requests root-relative /api/...
    let nodeMatch = pathname.match(/^\/nodes\/([^/]+)(\/.*)?$/);
    let fallbackStripped = null;
    if (!nodeMatch && !pathname.startsWith('/api/hub/') && req.headers.referer) {
      try {
        const refPath = new URL(req.headers.referer).pathname;
        const refMatch = refPath.match(/^\/nodes\/([^/]+)\//);
        if (refMatch) {
          nodeMatch = [pathname, refMatch[1], pathname];
          fallbackStripped = `${pathname}${url.search}`;
        }
      } catch {}
    }

    if (nodeMatch) {
      const nodeId = decodeURIComponent(nodeMatch[1]);
      if (!nodeMatch[2]) {
        // Ensure trailing slash so DSH `<base href="./">` resolves relative assets cleanly!
        res.writeHead(302, { Location: `/nodes/${encodeURIComponent(nodeId)}/${url.search}` });
        res.end();
        return;
      }
      const strippedPath = fallbackStripped || `${nodeMatch[2]}${url.search}`;
      const node = nodes.get(nodeId);
      if (!node) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `Node "${nodeId}" not found` }));
        return;
      }

      if (node.kind === 'local') {
        await proxyHttpToUpstream(
          req,
          res,
          node.origin,
          { cookie: node.cookie, origin: node.origin },
          strippedPath,
        );
        return;
      }

      if (node.kind === 'direct') {
        await proxyHttpToUpstream(
          req,
          res,
          node.url,
          node.secret ? { 'x-agy-secret': node.secret } : {},
          strippedPath,
        );
        return;
      }

      if (node.kind === 'tunnel') {
        await proxyHttpOverTunnel(req, res, nodeId, strippedPath);
        return;
      }

      if (node.kind === 'relay') {
        // Prefer direct P2P when probed reachable; otherwise seamlessly route via Central Relay WSS
        if (node.p2pDirect?.url) {
          await proxyHttpToUpstream(
            req,
            res,
            node.p2pDirect.url,
            node.p2pDirect.secret ? { 'x-agy-secret': node.p2pDirect.secret } : {},
            strippedPath,
          );
          return;
        }
        await proxyHttpOverRelay(req, res, nodeId, strippedPath);
        return;
      }
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not Found');
  });

  // WebSocket Reverse Tunnel Server (`/api/hub/tunnel`) + Node WebSocket Proxy (`/nodes/<id>/...`)
  const wss = new WebSocketServer({ noServer: true });

  function pipeDirectWs(clientWs, targetUrl, extraHeaders) {
    const upstreamWs = new WebSocket(targetUrl, { headers: extraHeaders });
    const pending = [];

    upstreamWs.on('open', () => {
      for (const item of pending) {
        try {
          upstreamWs.send(item.data, { binary: item.isBinary });
        } catch {}
      }
      pending.length = 0;
    });
    upstreamWs.on('message', (data, isBinary) => {
      if (clientWs.readyState === WebSocket.OPEN) {
        clientWs.send(isBinary ? data : data.toString('utf8'), { binary: isBinary });
      }
    });
    upstreamWs.on('close', () => {
      try {
        clientWs.close();
      } catch {}
    });
    upstreamWs.on('error', () => {
      try {
        clientWs.close();
      } catch {}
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
      try {
        upstreamWs.close();
      } catch {}
    });
  }

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url || '/', `http://127.0.0.1:${actualPort}`);
    if (url.pathname === '/api/hub/tunnel') {
      const secret = url.searchParams.get('secret') || '';
      if (secret !== hubSecret) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        const rawName = url.searchParams.get('name') || 'remote';
        const nodeId = safeNodeId(rawName);
        const inflight = new Map();
        const wsClients = new Map();
        tunnels.set(nodeId, { ws, inflight, wsClients });

        const node = {
          id: nodeId,
          name: rawName,
          kind: 'tunnel',
          online: true,
          telemetry: nodes.get(nodeId)?.telemetry || {},
          lastSeenAt: new Date().toISOString(),
        };
        nodes.set(nodeId, node);
        writeNodeCache(node);
        broadcastFleet();

        ws.on('message', (raw) => {
          let msg;
          try {
            msg = JSON.parse(raw.toString('utf8'));
          } catch {
            return;
          }
          if (msg.type === 'hello' || msg.type === 'pong') {
            node.telemetry = msg.telemetry || node.telemetry;
            node.lastSeenAt = new Date().toISOString();
            node.online = true;
            writeNodeCache(node);
            persistFleet();
            broadcastFleet();
            return;
          }

          if (msg.wsId && (msg.type === 'ws_msg' || msg.type === 'ws_close' || msg.type === 'ws_error' || msg.type === 'ws_opened')) {
            const clientWs = wsClients.get(msg.wsId);
            if (!clientWs) return;
            if (msg.type === 'ws_msg' && clientWs.readyState === WebSocket.OPEN) {
              const buf = Buffer.from(msg.dataBase64 || '', 'base64');
              clientWs.send(msg.isBinary ? buf : buf.toString('utf8'), { binary: Boolean(msg.isBinary) });
            } else if (msg.type === 'ws_close' || msg.type === 'ws_error') {
              wsClients.delete(msg.wsId);
              try {
                clientWs.close();
              } catch {}
            }
            return;
          }

          const targetRes = inflight.get(msg.reqId);
          if (!targetRes) return;
          if (msg.type === 'res_head') {
            if (!targetRes.headersSent) {
              targetRes.writeHead(msg.status || 200, msg.headers || {});
            }
          } else if (msg.type === 'res_chunk') {
            targetRes.write(Buffer.from(msg.chunk, 'base64'));
          } else if (msg.type === 'res_end') {
            targetRes.end();
            inflight.delete(msg.reqId);
          } else if (msg.type === 'res_error') {
            if (!targetRes.headersSent) {
              targetRes.writeHead(502, { 'Content-Type': 'application/json' });
              targetRes.end(JSON.stringify({ error: msg.error }));
            } else {
              targetRes.end();
            }
            inflight.delete(msg.reqId);
          }
        });

        ws.on('close', () => {
          for (const res of inflight.values()) {
            try {
              res.end();
            } catch {}
          }
          inflight.clear();
          for (const cws of wsClients.values()) {
            try {
              cws.close();
            } catch {}
          }
          wsClients.clear();
          if (tunnels.get(nodeId)?.ws === ws) tunnels.delete(nodeId);
          node.online = false;
          writeNodeCache(node);
          broadcastFleet();
        });
      });
      return;
    }

    // Proxy Node WebSockets (e.g. `@deepseek-ai/dsh` `/nodes/<nodeId>/api/remote.mux`)
    const nodeWsMatch = url.pathname.match(/^\/nodes\/([^/]+)(\/.*)$/);
    if (nodeWsMatch) {
      const nodeId = decodeURIComponent(nodeWsMatch[1]);
      const strippedPath = `${nodeWsMatch[2]}${url.search}`;
      const node = nodes.get(nodeId);
      if (!node) {
        socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
        socket.destroy();
        return;
      }

      wss.handleUpgrade(req, socket, head, (clientWs) => {
        if (node.kind === 'local') {
          const wsOrigin = node.origin.replace(/^http/, 'ws');
          pipeDirectWs(clientWs, `${wsOrigin}${strippedPath}`, {
            cookie: node.cookie,
            origin: node.origin,
          });
          return;
        }

        if (node.kind === 'direct' || (node.kind === 'relay' && node.p2pDirect?.url)) {
          const baseUrl = node.kind === 'direct' ? node.url : node.p2pDirect.url;
          const secret = node.kind === 'direct' ? node.secret : node.p2pDirect.secret;
          const wsBase = baseUrl.replace(/^http/, 'ws');
          pipeDirectWs(clientWs, `${wsBase}${strippedPath}`, secret ? { 'x-agy-secret': secret } : {});
          return;
        }

        if (node.kind === 'tunnel') {
          const tun = tunnels.get(nodeId);
          if (!tun || tun.ws.readyState !== 1) {
            clientWs.close(1013, 'Tunnel offline');
            return;
          }
          const wsId = `ws_${crypto.randomBytes(6).toString('hex')}`;
          tun.wsClients.set(wsId, clientWs);
          tun.ws.send(JSON.stringify({ type: 'ws_open', wsId, path: strippedPath }));

          clientWs.on('message', (data, isBinary) => {
            if (tun.ws.readyState !== 1) return;
            const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
            tun.ws.send(
              JSON.stringify({
                type: 'ws_msg',
                wsId,
                isBinary: Boolean(isBinary),
                dataBase64: buf.toString('base64'),
              }),
            );
          });
          clientWs.on('close', () => {
            tun.wsClients.delete(wsId);
            if (tun.ws.readyState === 1) {
              tun.ws.send(JSON.stringify({ type: 'ws_close', wsId }));
            }
          });
          return;
        }

        if (node.kind === 'relay') {
          if (!relayState.ws || relayState.ws.readyState !== 1) {
            clientWs.close(1013, 'Relay offline');
            return;
          }
          const wsId = `ws_${crypto.randomBytes(6).toString('hex')}`;
          relayState.wsClients.set(wsId, clientWs);
          void sendRelayToNode(nodeId, {
            type: 'ws_open',
            wsId,
            path: strippedPath,
          }).catch(() => {
            relayState.wsClients.delete(wsId);
            try {
              clientWs.close(1011, 'Relay E2EE handshake failed');
            } catch {}
          });

          clientWs.on('message', (data, isBinary) => {
            if (!relayState.ws || relayState.ws.readyState !== 1) return;
            const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
            void sendRelayToNode(nodeId, {
              type: 'ws_msg',
              wsId,
              isBinary: Boolean(isBinary),
              dataBase64: buf.toString('base64'),
            }).catch(() => {});
          });
          clientWs.on('close', () => {
            relayState.wsClients.delete(wsId);
            if (relayState.ws && relayState.ws.readyState === 1) {
              void sendRelayToNode(nodeId, {
                type: 'ws_close',
                wsId,
              }).catch(() => {});
            }
          });
        }
      });
      return;
    }

    socket.destroy();
  });

  // Periodic health check for direct nodes + tunnel heartbeats
  const healthTimer = setInterval(async () => {
    for (const [id, tun] of tunnels.entries()) {
      if (tun.ws.readyState === 1) {
        try {
          tun.ws.send(JSON.stringify({ type: 'ping' }));
        } catch {}
      } else {
        tunnels.delete(id);
      }
    }
    let changed = false;
    for (const node of nodes.values()) {
      if (node.kind !== 'direct' || !node.url) continue;
      try {
        const r = await fetch(`${node.url}/_agy/info`, {
          headers: node.secret ? { 'x-agy-secret': node.secret } : {},
          signal: AbortSignal.timeout(4000),
        });
        const nextOnline = r.ok;
        if (nextOnline !== node.online) changed = true;
        node.online = nextOnline;
        if (nextOnline) {
          node.telemetry = await r.json();
          node.lastSeenAt = new Date().toISOString();
          writeNodeCache(node);
        }
      } catch {
        if (node.online) changed = true;
        node.online = false;
      }
    }
    if (changed) broadcastFleet();
  }, 15_000);

  await new Promise((resolve) => server.listen(port, host, resolve));
  const addr = server.address();
  actualPort = typeof addr === 'object' && addr ? addr.port : port;
  const hubUrl = `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${actualPort}`;

  if (relayCfg.url) {
    connectRelay();
  }

  if (!opts.quiet) {
    console.log('');
    console.log('  ✦ Antigravity Mission Control Hub (Multi-Machine Remote Control)');
    console.log(`  ➜ Mission Control: ${hubUrl}`);
    console.log(`  ➜ Local Engine:    ${localDsh.origin} (@deepseek-ai/dsh)`);
    console.log(`  ➜ Pairing Secret:  ${hubSecret}`);
    if (relayCfg.url) {
      console.log(`  ➜ Central Relay:   ${relayCfg.url} (fleet: ${relayCfg.fleet})`);
    }
    console.log('');
    console.log('  Connect any remote machine (VPS / GPU server / Colab) with:');
    console.log(`    bun run daemon -- --name gpu-box --hub ${hubUrl} --secret ${hubSecret}`);
    console.log('');
  }

  return {
    url: hubUrl,
    port: actualPort,
    secret: hubSecret,
    localDsh,
    server,
    async stop() {
      relayState.stopped = true;
      disconnectRelay();
      clearInterval(healthTimer);
      for (const r of sseClients) {
        try {
          r.end();
        } catch {}
      }
      sseClients.clear();
      for (const tun of tunnels.values()) {
        try {
          tun.ws.close();
        } catch {}
      }
      tunnels.clear();
      await new Promise((r) => server.close(r));
      await localDsh.stop();
    },
  };
}
