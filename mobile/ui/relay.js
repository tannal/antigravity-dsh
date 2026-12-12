/** Browser/Android-side adapter for the Antigravity Relay protocol (Challenge-Response + E2EE). */
import {
  computeAuthProof,
  decryptEnvelope,
  decryptMetadata,
  deriveE2EESession,
  encryptEnvelope,
  fromBase64,
  generateEphemeralKeyPair,
  signEphemeralPub,
  toBase64,
  verifyEphemeralPub,
} from './e2ee.js';

// Narrow only DSH's default opening window. Older records remain available
// through session/page, with the original cursor and jump semantics.
function mobileHistoryWindow(data) {
  if (typeof data !== 'string' || !data.includes('session/follow')) return data;
  try {
    const frame = JSON.parse(data);
    const request = frame?.payload?.args?.request;
    if (frame?.type === 'open' && frame.endpoint === 'session/follow' &&
        request?.maxMessages === 500 && request.turnWindow?.minMessages === 50 &&
        request.turnWindow.minTurns === 2 && request.beforeSeq == null) {
      request.maxMessages = 16;
      request.turnWindow = { ...request.turnWindow, minMessages: 8, minTurns: 1 };
      return JSON.stringify(frame);
    }
  } catch { /* Forward unknown wire formats unchanged. */ }
  return data;
}

export class RelayClient extends EventTarget {
  constructor(WebSocketClass = WebSocket) {
    super();
    this.WebSocketClass = WebSocketClass;
    this.socket = null;
    this.pending = new Map();
    this.channels = new Map();
    this.peers = new Map();
    this.e2eeSessions = new Map();
    this.nextId = 0;
    this.fleet = 'default';
    this.token = '';
    this.e2eeKey = '';
    this.hubId = null;
    this.ephKeyPair = null;
    this.hubAuth = '';
  }

  get e2eeSecret() {
    return this.e2eeKey || this.token || '';
  }

  connect(server, fleet, token, e2eeKey = '') {
    const url = new URL(server);
    if (
      !['ws:', 'wss:', 'http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !['/', '/ws/relay'].includes(url.pathname)
    ) {
      throw new Error('Invalid relay address');
    }
    const fleetName = fleet || 'default';
    const clientName = 'android';
    url.protocol = url.protocol === 'https:' ? 'wss:' : url.protocol === 'http:' ? 'ws:' : url.protocol;
    url.pathname = '/ws/relay';
    url.searchParams.set('role', 'hub');
    url.searchParams.set('fleet', fleetName);
    url.searchParams.set('name', clientName);
    // Challenge-response auth: never place plaintext token in the WebSocket URL
    url.searchParams.set('auth', 'challenge');

    this.disconnect();
    this.fleet = fleetName;
    this.token = token || '';
    this.e2eeKey = e2eeKey || '';

    const socket = new this.WebSocketClass(url.toString());
    this.socket = socket;

    const handleInnerMessage = async (msg, encrypted = false) => {
      const channel = this.channels.get(msg.wsId);
      if (channel) {
        if (msg.type === 'ws_opened') channel.dispatchEvent(new Event('open'));
        else if (msg.type === 'ws_msg') {
          let bytes = fromBase64(msg.dataBase64 || '');
          if (msg.encoding === 'gzip' && encrypted) {
            try {
              const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
              bytes = new Uint8Array(await new Response(stream).arrayBuffer());
            } catch {
              channel.close();
              channel.dispatchEvent(new Event('error'));
              return;
            }
            if (this.channels.get(msg.wsId) !== channel) return;
          }
          channel.dispatchEvent(
            new MessageEvent('message', {
              data: msg.isBinary ? bytes.buffer : new TextDecoder().decode(bytes),
            }),
          );
        } else if (msg.type === 'ws_close' || msg.type === 'ws_error') {
          this.channels.delete(msg.wsId);
          channel.dispatchEvent(new Event(msg.type === 'ws_error' ? 'error' : 'close'));
        }
      }
      const pending = this.pending.get(msg.reqId);
      if (!pending) return;
      if (msg.type === 'res_head') {
        pending.status = msg.status;
        pending.headers = msg.headers || {};
        pending.onPart?.({ type: 'head', status: pending.status, headers: pending.headers });
      } else if (msg.type === 'res_chunk') {
        try {
          const bytes = fromBase64(msg.chunk);
          if (pending.onPart) pending.onPart({ type: 'chunk', bytes });
          else pending.chunks.push(bytes);
        } catch {
          this.pending.delete(msg.reqId);
          pending.reject(new Error('Invalid relay response'));
        }
      } else if (msg.type === 'res_end') {
        this.pending.delete(msg.reqId);
        pending.onPart?.({ type: 'end' });
        pending.resolve({ status: pending.status, headers: pending.headers, body: new Blob(pending.chunks) });
      } else if (msg.type === 'res_error') {
        this.pending.delete(msg.reqId);
        pending.reject(new Error(msg.error || 'Relay request failed'));
      }
    };

    const syncPeers = async (daemons = []) => {
      const secret = this.e2eeSecret;
      const nextList = [];
      const seen = new Set();
      for (const d of daemons) {
        seen.add(d.id);
        let telemetry = d.telemetry || {};
        let directCandidates = d.directCandidates || [];
        if (d.e2eeMeta && secret) {
          try {
            const dec = await decryptMetadata(secret, this.fleet, d.id, d.e2eeMeta);
            if (dec?.telemetry) telemetry = dec.telemetry;
            if (Array.isArray(dec?.directCandidates)) directCandidates = dec.directCandidates;
          } catch {}
        }
        let e2eeVerified = false;
        if (d.e2eePub && d.e2eeAuth && secret) {
          try {
            e2eeVerified = await verifyEphemeralPub(
              secret,
              'daemon',
              { fleet: this.fleet, peerId: d.id, pubB64: d.e2eePub },
              d.e2eeAuth,
            );
          } catch {}
        }
        const cached = this.e2eeSessions.get(d.id);
        if (cached && cached.daemonPubB64 !== d.e2eePub) {
          this.e2eeSessions.delete(d.id);
        }
        const normalized = {
          ...d,
          telemetry,
          directCandidates,
          e2eeVerified,
        };
        this.peers.set(d.id, normalized);
        nextList.push(normalized);
      }
      for (const id of [...this.peers.keys()]) {
        if (!seen.has(id)) {
          this.peers.delete(id);
          this.e2eeSessions.delete(id);
        }
      }
      this.dispatchEvent(new CustomEvent('peers', { detail: nextList }));
    };

    return new Promise((resolve, reject) => {
      let settled = false;
      const failConnect = (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      };

      socket.onmessage = (event) => {
        if (this.socket !== socket) return;
        let msg;
        try {
          msg = JSON.parse(event.data);
        } catch {
          return;
        }

        if (msg.type === 'auth_challenge' && msg.nonce) {
          void computeAuthProof(this.token, {
            nonce: msg.nonce,
            role: 'hub',
            fleet: this.fleet,
            name: clientName,
          })
            .then((proof) => {
              if (this.socket === socket && socket.readyState === 1) {
                socket.send(JSON.stringify({ type: 'auth_response', proof }));
              }
            })
            .catch((err) => failConnect(err));
          return;
        }

        if (msg.type === 'welcome') {
          this.hubId = msg.hubId || null;
          void (async () => {
            if (this.e2eeSecret && this.hubId) {
              const pair = await generateEphemeralKeyPair();
              const auth = await signEphemeralPub(this.e2eeSecret, 'hub', {
                fleet: this.fleet,
                peerId: this.hubId,
                pubB64: pair.pubB64,
              });
              if (this.socket !== socket) return;
              this.ephKeyPair = pair;
              this.hubAuth = auth;
            }
            await syncPeers(msg.daemons || []);
            if (!settled) {
              settled = true;
              resolve();
            }
          })().catch((err) => failConnect(err));
          return;
        }

        if (msg.type === 'fleet_peers') {
          void syncPeers(msg.daemons || []);
          return;
        }

        if (msg.type === 'e2ee' && msg.fromNodeId) {
          const sessionPromise = this._getOrCreateE2eeSession(msg.fromNodeId);
          if (!sessionPromise) return;
          void sessionPromise
            .then((session) => {
              session.recvChain = session.recvChain
                .then(async () => {
                  const inner = await decryptEnvelope(session, 'd2h', msg);
                  await handleInnerMessage(inner, true);
                })
                .catch(() => {});
            })
            .catch(() => {});
          return;
        }

        void handleInnerMessage(msg).catch(() => {});
      };

      socket.onclose = (ev) => {
        if (this.socket !== socket) return;
        this.socket = null;
        this.hubId = null;
        this.ephKeyPair = null;
        this.hubAuth = '';
        this.peers.clear();
        this.e2eeSessions.clear();
        for (const request of this.pending.values()) request.reject(new Error('Relay disconnected'));
        this.pending.clear();
        for (const channel of this.channels.values()) channel.dispatchEvent(new Event('close'));
        this.channels.clear();
        this.dispatchEvent(new Event('disconnected'));
        const reason = ev?.code === 4003 ? 'Relay authentication failed (invalid token)' : 'Relay closed connection before opening';
        failConnect(new Error(reason));
      };

      socket.onerror = () => failConnect(new Error('Unable to connect to relay'));
    });
  }

  _getOrCreateE2eeSession(nodeId) {
    const peer = this.peers.get(nodeId);
    const secret = this.e2eeSecret;
    if (!peer || !peer.e2eePub || !secret || !this.ephKeyPair || !this.hubId) return null;

    const existing = this.e2eeSessions.get(nodeId);
    if (existing && existing.daemonPubB64 === peer.e2eePub) return existing.promise;

    const promise = (async () => {
      const ok = await verifyEphemeralPub(
        secret,
        'daemon',
        { fleet: this.fleet, peerId: nodeId, pubB64: peer.e2eePub },
        peer.e2eeAuth,
      );
      if (!ok) throw new Error(`E2EE authentication failed for "${nodeId}"`);
      return deriveE2EESession({
        secret,
        myPrivateKey: this.ephKeyPair.privateKey,
        peerPubB64: peer.e2eePub,
        hubPubB64: this.ephKeyPair.pubB64,
        daemonPubB64: peer.e2eePub,
        fleet: this.fleet,
        hubId: this.hubId,
        nodeId,
      });
    })();

    this.e2eeSessions.set(nodeId, { daemonPubB64: peer.e2eePub, promise });
    return promise;
  }

  _sendToNode(nodeId, innerObj) {
    const socket = this.socket;
    if (!socket || socket.readyState !== 1) {
      return Promise.reject(new Error('Relay disconnected'));
    }
    const peer = this.peers.get(nodeId);
    const sessionPromise = this._getOrCreateE2eeSession(nodeId);
    if (sessionPromise) {
      return sessionPromise.then((session) => {
        const next = session.sendChain.then(async () => {
          if (this.socket !== socket || socket.readyState !== 1) return;
          const env = await encryptEnvelope(session, 'h2d', innerObj);
          const outer = { type: 'e2ee', targetNodeId: nodeId, ...env };
          if (!session.announcedPub) {
            outer.hubPub = this.ephKeyPair.pubB64;
            outer.hubAuth = this.hubAuth;
            session.announcedPub = true;
          }
          socket.send(JSON.stringify(outer));
        });
        session.sendChain = next.catch(() => {});
        return next;
      });
    }

    if (this.e2eeKey && !peer?.e2eePub) {
      return Promise.reject(new Error(`Node "${nodeId}" does not support E2EE`));
    }

    socket.send(JSON.stringify({ ...innerObj, targetNodeId: nodeId }));
    return Promise.resolve();
  }

  openSocket(node, path, protocols = []) {
    if (!this.socket || this.socket.readyState !== 1) throw new Error('Relay disconnected');
    const wsId = `mobile_ws_${++this.nextId}`;
    const channel = new EventTarget();
    const sendMessage = (type, extra = {}) =>
      this._sendToNode(node, { type, wsId, ...extra }).catch(() => {
        channel.dispatchEvent(new Event('error'));
      });
    const mux = path === '/api/remote.mux';
    const acceptGzip = mux && !!this.peers.get(node)?.e2eePub && typeof DecompressionStream === 'function';
    let sendQueue = Promise.resolve();
    channel.send = (data) => {
      sendQueue = sendQueue
        .then(async () => {
          const bytes =
            typeof data === 'string'
              ? new TextEncoder().encode(mux ? mobileHistoryWindow(data) : data)
              : data instanceof Blob
                ? new Uint8Array(await data.arrayBuffer())
                : new Uint8Array(data);
          await sendMessage('ws_msg', { isBinary: typeof data !== 'string', dataBase64: toBase64(bytes) });
        })
        .catch(() => channel.dispatchEvent(new Event('error')));
    };
    channel.close = () => {
      if (this.socket?.readyState === 1) void sendMessage('ws_close');
      this.channels.delete(wsId);
    };
    this.channels.set(wsId, channel);
    void sendMessage('ws_open', { path, protocols, acceptGzip });
    return channel;
  }

  request(node, path, { method = 'GET', headers = {}, bodyBase64 = '' } = {}, onPart = null) {
    if (!this.socket || this.socket.readyState !== 1) return Promise.reject(new Error('Relay disconnected'));
    if (!path.startsWith('/') || path.startsWith('//')) return Promise.reject(new Error('Invalid request path'));
    const reqId = `mobile_${++this.nextId}`;
    return new Promise((resolve, reject) => {
      this.pending.set(reqId, { resolve, reject, chunks: [], status: 502, headers: {}, onPart });
      this._sendToNode(node, { type: 'relay_req', reqId, method, path, headers, bodyBase64 }).catch((error) => {
        this.pending.delete(reqId);
        reject(error);
      });
    });
  }

  disconnect() {
    const socket = this.socket;
    this.socket = null;
    this.hubId = null;
    this.ephKeyPair = null;
    this.hubAuth = '';
    this.peers.clear();
    this.e2eeSessions.clear();
    for (const request of this.pending.values()) request.reject(new Error('Relay disconnected'));
    this.pending.clear();
    for (const channel of this.channels.values()) channel.dispatchEvent(new Event('close'));
    this.channels.clear();
    if (socket) socket.close();
  }
}
