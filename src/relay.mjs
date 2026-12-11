#!/usr/bin/env node
/**
 * Antigravity Thin Control & Relay Server (`antigravity relay` / `bun run relay`)
 *
 * Inspired by Tailscale (Control Plane + DERP Relay) & RustDesk (`hbbs` + `hbbr`):
 *   - Thin Server: zero LLM execution, zero workspace files, zero heavy UI state.
 *   - Heavy Daemon (`a17` / GPU boxes) & Heavy Client (Windows Hub) both dial OUTBOUND WSS.
 *   - Control Plane: fleet-scoped device presence, P2P direct candidate exchange,
 *     opaque P2P signaling (`p2p_signal`), and pluggable Auth/RBAC/Context hooks.
 *   - Relay Plane: DERP-style HTTP/SSE stream forwarding when P2P direct is blocked by NAT.
 */

import crypto from 'node:crypto';
import http from 'node:http';
import { WebSocketServer } from 'ws';
import { E2EE_SUITE, randomBase64Url, verifyAuthProof } from './e2ee.mjs';

function safeId(raw, fallback = 'node') {
  return (
    String(raw || fallback)
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, '-')
      .replace(/-+/g, '-')
      .slice(0, 32) || fallback
  );
}

function getClientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) {
    return xff.split(',')[0].trim();
  }
  const addr = req.socket?.remoteAddress || '';
  return addr.startsWith('::ffff:') ? addr.slice(7) : addr;
}

/**
 * Default authentication hook (extensible for future User/RBAC/OAuth/Context ACLs).
 * Supports either a single shared server token or a JSON map of `{ [fleetId]: token }`
 * via `opts.fleetTokens` / `AGY_FLEET_TOKENS`.
 */
function defaultAuthHook({ fleet, token, serverToken, fleetTokens }) {
  if (fleetTokens && Object.keys(fleetTokens).length > 0) {
    const expected = fleetTokens[fleet];
    if (!expected || token !== expected) {
      return { ok: false, reason: 'Invalid fleet token' };
    }
    return { ok: true, principal: { fleet, roleScope: 'fleet-member' } };
  }
  if (serverToken && token !== serverToken) {
    return { ok: false, reason: 'Invalid relay token' };
  }
  return { ok: true, principal: { fleet, roleScope: 'fleet-member' } };
}

export async function startRelayServer(opts = {}) {
  const host = opts.host || process.env.HOST || '0.0.0.0';
  const port = opts.port ?? Number(process.env.PORT ?? 8787);
  const serverToken =
    opts.token ??
    process.env.AGY_RELAY_TOKEN ??
    `agy_relay_${crypto.randomBytes(12).toString('hex')}`;

  let fleetTokens = opts.fleetTokens || null;
  if (!fleetTokens && process.env.AGY_FLEET_TOKENS) {
    try {
      fleetTokens = JSON.parse(process.env.AGY_FLEET_TOKENS);
    } catch {
      fleetTokens = null;
    }
  }

  const authHook = opts.authHook || defaultAuthHook;
  const startedAt = Date.now();

  // fleetId -> { daemons: Map<nodeId, DaemonEntry>, hubs: Map<hubId, HubEntry> }
  const fleets = new Map();

  function getFleet(fleetId) {
    let f = fleets.get(fleetId);
    if (!f) {
      f = { daemons: new Map(), hubs: new Map() };
      fleets.set(fleetId, f);
    }
    return f;
  }

  function serializeDaemon(d) {
    return {
      id: d.id,
      name: d.name,
      online: true,
      observedIp: d.e2eeMeta ? undefined : d.observedIp,
      telemetry: d.telemetry || {},
      directCandidates: d.directCandidates || [],
      e2eeSuite: d.e2eeSuite || undefined,
      e2eePub: d.e2eePub || undefined,
      e2eeAuth: d.e2eeAuth || undefined,
      e2eeMeta: d.e2eeMeta || undefined,
      capabilities: d.capabilities || {},
      contextMeta: d.contextMeta || {},
      connectedAt: d.connectedAt,
      lastSeenAt: d.lastSeenAt,
    };
  }

  function broadcastFleetPeers(fleetId) {
    const f = fleets.get(fleetId);
    if (!f) return;
    const payload = JSON.stringify({
      type: 'fleet_peers',
      fleet: fleetId,
      daemons: [...f.daemons.values()].map(serializeDaemon),
      ts: Date.now(),
    });
    for (const hub of f.hubs.values()) {
      if (hub.ws.readyState === 1) {
        try {
          hub.ws.send(payload);
        } catch {}
      }
    }
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', `http://127.0.0.1:${port}`);
    if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/')) {
      let daemonCount = 0;
      let hubCount = 0;
      for (const f of fleets.values()) {
        daemonCount += f.daemons.size;
        hubCount += f.hubs.size;
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          ok: true,
          service: 'antigravity-relay',
          mode: 'thin-control-and-relay',
          e2ee: E2EE_SUITE,
          authModes: ['challenge-hmac-sha256', 'token-legacy'],
          fleets: fleets.size,
          daemons: daemonCount,
          hubs: hubCount,
          uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
        }),
      );
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not Found' }));
  });

  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', async (req, socket, head) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (url.pathname !== '/ws/relay') {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }

    const role = url.searchParams.get('role') || '';
    const fleetId = safeId(url.searchParams.get('fleet') || 'default', 'default');
    const authMode = url.searchParams.get('auth') || '';
    const token =
      url.searchParams.get('token') ||
      (typeof req.headers['x-agy-token'] === 'string' ? req.headers['x-agy-token'] : '');
    const rawName = url.searchParams.get('name') || role || 'peer';
    const nodeId = safeId(url.searchParams.get('nodeId') || rawName, role || 'peer');

    if (role !== 'daemon' && role !== 'hub') {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }

    const expectedTokenForFleet =
      fleetTokens && Object.keys(fleetTokens).length > 0
        ? fleetTokens[fleetId] || ''
        : serverToken || '';

    const admitPeer = (ws, authResult) => {
      const fleet = getFleet(fleetId);
      const observedIp = getClientIp(req);
      const nowIso = new Date().toISOString();

      if (role === 'daemon') {
        // Replace existing connection with same nodeId if reconnecting
        const prev = fleet.daemons.get(nodeId);
        if (prev && prev.ws !== ws) {
          try {
            prev.ws.close(4001, 'Replaced by newer daemon connection');
          } catch {}
        }

        const entry = {
          id: nodeId,
          name: rawName,
          ws,
          observedIp,
          telemetry: {},
          directCandidates: [],
          e2eeSuite: '',
          e2eePub: '',
          e2eeAuth: '',
          e2eeMeta: null,
          capabilities: {},
          contextMeta: {},
          principal: authResult.principal,
          connectedAt: nowIso,
          lastSeenAt: nowIso,
        };
        fleet.daemons.set(nodeId, entry);

        ws.send(
          JSON.stringify({
            type: 'welcome',
            role: 'daemon',
            fleet: fleetId,
            nodeId,
            observedIp,
          }),
        );
        broadcastFleetPeers(fleetId);

        ws.on('message', (raw) => {
          let msg;
          try {
            msg = JSON.parse(raw.toString('utf8'));
          } catch {
            return;
          }

          if (msg.type === 'hello' || msg.type === 'pong') {
            if (msg.e2eeMeta) {
              entry.e2eeMeta = msg.e2eeMeta;
              entry.telemetry = {};
              entry.directCandidates = [];
            } else {
              if (msg.telemetry) entry.telemetry = msg.telemetry;
              if (Array.isArray(msg.directCandidates)) entry.directCandidates = msg.directCandidates;
            }
            if (typeof msg.e2eePub === 'string' && msg.e2eePub) entry.e2eePub = msg.e2eePub;
            if (typeof msg.e2eeAuth === 'string' && msg.e2eeAuth) entry.e2eeAuth = msg.e2eeAuth;
            if (typeof msg.e2eeSuite === 'string' && msg.e2eeSuite) entry.e2eeSuite = msg.e2eeSuite;
            if (msg.capabilities) entry.capabilities = msg.capabilities;
            if (msg.contextMeta) entry.contextMeta = msg.contextMeta;
            entry.lastSeenAt = new Date().toISOString();
            broadcastFleetPeers(fleetId);
            return;
          }

          // Blind E2EE envelope forwarding (Daemon -> Hub): Relay never sees inner payload
          if (msg.type === 'e2ee' && msg.toHubId) {
            const hub = fleet.hubs.get(msg.toHubId);
            if (hub && hub.ws.readyState === 1) {
              try {
                hub.ws.send(
                  JSON.stringify({
                    type: 'e2ee',
                    fromNodeId: nodeId,
                    seq: msg.seq,
                    iv: msg.iv,
                    ct: msg.ct,
                  }),
                );
              } catch {}
            }
            return;
          }

          // Legacy plaintext HTTP/SSE and WebSocket frames back to the requesting Hub
          if (
            msg.toHubId &&
            (msg.type === 'res_head' ||
              msg.type === 'res_chunk' ||
              msg.type === 'res_end' ||
              msg.type === 'res_error' ||
              msg.type === 'ws_opened' ||
              msg.type === 'ws_msg' ||
              msg.type === 'ws_close' ||
              msg.type === 'ws_error')
          ) {
            const hub = fleet.hubs.get(msg.toHubId);
            if (hub && hub.ws.readyState === 1) {
              try {
                hub.ws.send(raw.toString('utf8'));
              } catch {}
            }
            return;
          }

          // Opaque P2P signaling (ICE / STUN / hole-punching) from Daemon -> Hub
          if (msg.type === 'p2p_signal' && msg.toHubId) {
            const hub = fleet.hubs.get(msg.toHubId);
            if (hub && hub.ws.readyState === 1) {
              try {
                hub.ws.send(
                  JSON.stringify({
                    type: 'p2p_signal',
                    fromNodeId: nodeId,
                    signal: msg.signal,
                  }),
                );
              } catch {}
            }
          }
        });

        ws.on('close', () => {
          if (fleet.daemons.get(nodeId)?.ws === ws) {
            fleet.daemons.delete(nodeId);
            broadcastFleetPeers(fleetId);
          }
          if (fleet.daemons.size === 0 && fleet.hubs.size === 0) {
            fleets.delete(fleetId);
          }
        });
        return;
      }

      // role === 'hub'
      const hubId = `hub_${crypto.randomBytes(6).toString('hex')}`;
      const hubEntry = {
        id: hubId,
        name: rawName,
        ws,
        observedIp,
        principal: authResult.principal,
        connectedAt: nowIso,
      };
      fleet.hubs.set(hubId, hubEntry);

      ws.send(
        JSON.stringify({
          type: 'welcome',
          role: 'hub',
          fleet: fleetId,
          hubId,
          observedIp,
          daemons: [...fleet.daemons.values()].map(serializeDaemon),
        }),
      );

      ws.on('message', (raw) => {
        let msg;
        try {
          msg = JSON.parse(raw.toString('utf8'));
        } catch {
          return;
        }

        if (msg.type === 'ping') {
          ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
          return;
        }

        // Blind E2EE envelope forwarding (Hub -> Daemon): Relay never sees inner payload
        if (msg.type === 'e2ee' && msg.targetNodeId) {
          const daemon = fleet.daemons.get(msg.targetNodeId);
          if (!daemon || daemon.ws.readyState !== 1) {
            ws.send(
              JSON.stringify({
                type: 'e2ee_error',
                targetNodeId: msg.targetNodeId,
                error: `Daemon "${msg.targetNodeId}" is offline on relay`,
              }),
            );
            return;
          }
          try {
            daemon.ws.send(
              JSON.stringify({
                type: 'e2ee',
                fromHubId: hubId,
                hubPub: msg.hubPub,
                hubAuth: msg.hubAuth,
                seq: msg.seq,
                iv: msg.iv,
                ct: msg.ct,
              }),
            );
          } catch {}
          return;
        }

        // Forward HTTP/SSE request to target Daemon within the SAME fleet
        if (msg.type === 'relay_req' && msg.targetNodeId) {
          const daemon = fleet.daemons.get(msg.targetNodeId);
          if (!daemon || daemon.ws.readyState !== 1) {
            ws.send(
              JSON.stringify({
                type: 'res_error',
                reqId: msg.reqId,
                error: `Daemon "${msg.targetNodeId}" is offline on relay`,
              }),
            );
            return;
          }
          try {
            daemon.ws.send(
              JSON.stringify({
                type: 'relay_req',
                fromHubId: hubId,
                reqId: msg.reqId,
                method: msg.method,
                path: msg.path,
                headers: msg.headers,
                bodyBase64: msg.bodyBase64,
              }),
            );
          } catch (err) {
            ws.send(
              JSON.stringify({
                type: 'res_error',
                reqId: msg.reqId,
                error: `Relay forward failed: ${err}`,
              }),
            );
          }
          return;
        }

        // Forward multiplexed WebSocket frames (e.g. DSH /api/remote.mux) Hub -> Daemon
        if (
          (msg.type === 'ws_open' || msg.type === 'ws_msg' || msg.type === 'ws_close') &&
          msg.targetNodeId
        ) {
          const daemon = fleet.daemons.get(msg.targetNodeId);
          if (!daemon || daemon.ws.readyState !== 1) {
            if (msg.type === 'ws_open') {
              ws.send(
                JSON.stringify({
                  type: 'ws_error',
                  wsId: msg.wsId,
                  error: `Daemon "${msg.targetNodeId}" is offline on relay`,
                }),
              );
            }
            return;
          }
          try {
            daemon.ws.send(JSON.stringify({ ...msg, fromHubId: hubId }));
          } catch (err) {
            if (msg.type === 'ws_open') {
              ws.send(
                JSON.stringify({
                  type: 'ws_error',
                  wsId: msg.wsId,
                  error: `Relay WS forward failed: ${err}`,
                }),
              );
            }
          }
          return;
        }

        // Opaque P2P signaling (ICE / STUN / hole-punching) from Hub -> Daemon
        if (msg.type === 'p2p_signal' && msg.targetNodeId) {
          const daemon = fleet.daemons.get(msg.targetNodeId);
          if (daemon && daemon.ws.readyState === 1) {
            try {
              daemon.ws.send(
                JSON.stringify({
                  type: 'p2p_signal',
                  fromHubId: hubId,
                  signal: msg.signal,
                }),
              );
            } catch {}
          }
        }
      });

      ws.on('close', () => {
        fleet.hubs.delete(hubId);
        // Notify daemons in the same fleet so they drop cached E2EE session keys & WS channels
        const notice = JSON.stringify({ type: 'hub_closed', hubId });
        for (const d of fleet.daemons.values()) {
          if (d.ws.readyState === 1) {
            try {
              d.ws.send(notice);
            } catch {}
          }
        }
        if (fleet.daemons.size === 0 && fleet.hubs.size === 0) {
          fleets.delete(fleetId);
        }
      });
    };

    // Preferred auth: HMAC-SHA256 Challenge-Response (zero plaintext token on the wire)
    if (authMode === 'challenge' && !token) {
      wss.handleUpgrade(req, socket, head, (ws) => {
        const nonce = randomBase64Url(32);
        let settled = false;
        const timer = setTimeout(() => {
          if (!settled) {
            settled = true;
            try {
              ws.close(4003, 'Auth challenge timed out');
            } catch {}
          }
        }, 5000);

        const onFirstMessage = async (raw) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          ws.off('message', onFirstMessage);

          let msg;
          try {
            msg = JSON.parse(raw.toString('utf8'));
          } catch {
            ws.close(4003, 'Invalid auth response');
            return;
          }

          if (msg.type !== 'auth_response') {
            ws.close(4003, 'Expected auth_response');
            return;
          }

          let ok = false;
          if (!expectedTokenForFleet && !(fleetTokens && Object.keys(fleetTokens).length > 0)) {
            ok = true;
          } else if (expectedTokenForFleet) {
            ok = await verifyAuthProof(
              expectedTokenForFleet,
              { nonce, role, fleet: fleetId, name: rawName },
              msg.proof,
            );
          }

          if (!ok) {
            ws.close(4003, 'Unauthorized');
            return;
          }

          admitPeer(ws, { ok: true, principal: { fleet: fleetId, roleScope: 'fleet-member' } });
        };

        ws.on('message', onFirstMessage);
        ws.once('close', () => {
          settled = true;
          clearTimeout(timer);
        });

        ws.send(
          JSON.stringify({
            type: 'auth_challenge',
            nonce,
            alg: 'HMAC-SHA256',
          }),
        );
      });
      return;
    }

    // Legacy token-in-query/header auth (kept for backwards compatibility unless strictAuth is set)
    if (opts.strictAuth) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }

    const authResult = await authHook({
      role,
      fleet: fleetId,
      token,
      nodeId,
      name: rawName,
      req,
      serverToken,
      fleetTokens,
    });
    if (!authResult?.ok) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      admitPeer(ws, authResult);
    });
  });

  // Periodic keepalive ping to all connected daemons
  const keepaliveTimer = setInterval(() => {
    const pingMsg = JSON.stringify({ type: 'ping', ts: Date.now() });
    for (const f of fleets.values()) {
      for (const d of f.daemons.values()) {
        if (d.ws.readyState === 1) {
          try {
            d.ws.send(pingMsg);
          } catch {}
        }
      }
    }
  }, 20_000);

  await new Promise((resolve) => server.listen(port, host, resolve));
  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  const httpUrl = `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${actualPort}`;
  const wsUrl = `ws://${host === '0.0.0.0' ? '127.0.0.1' : host}:${actualPort}`;

  if (!opts.quiet) {
    console.log('');
    console.log('  ✦ Antigravity Thin Control & Relay Server');
    console.log(`  ➜ Listen:      ${host}:${actualPort}`);
    console.log(`  ➜ Health:      ${httpUrl}/health`);
    console.log(`  ➜ Relay WSS:   ${wsUrl}/ws/relay`);
    console.log(`  ➜ Fleet Token: ${serverToken}`);
    console.log('');
    console.log('  Connect a remote Daemon (e.g. a17 behind NAT):');
    console.log(`    bun run daemon -- --name a17 --relay ${wsUrl} --token ${serverToken}`);
    console.log('  Connect a Client Hub (e.g. Windows laptop behind NAT):');
    console.log(`    bun start -- --relay ${wsUrl} --token ${serverToken}`);
    console.log('');
  }

  return {
    url: httpUrl,
    wsUrl,
    port: actualPort,
    token: serverToken,
    server,
    async stop() {
      clearInterval(keepaliveTimer);
      for (const f of fleets.values()) {
        for (const d of f.daemons.values()) {
          try {
            d.ws.close();
          } catch {}
        }
        for (const h of f.hubs.values()) {
          try {
            h.ws.close();
          } catch {}
        }
      }
      fleets.clear();
      await new Promise((r) => server.close(r));
    },
  };
}
