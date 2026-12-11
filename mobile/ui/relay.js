/** Browser-side adapter for the existing Node relay protocol. */
export class RelayClient extends EventTarget {
  constructor(WebSocketClass = WebSocket) {
    super();
    this.WebSocketClass = WebSocketClass;
    this.socket = null;
    this.pending = new Map();
    this.channels = new Map();
    this.nextId = 0;
  }

  connect(server, fleet, token) {
    const url = new URL(server);
    if (!['ws:', 'wss:', 'http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || !['/', '/ws/relay'].includes(url.pathname)) throw new Error('Invalid relay address');
    url.protocol = url.protocol === 'https:' ? 'wss:' : url.protocol === 'http:' ? 'ws:' : url.protocol;
    url.pathname = '/ws/relay';
    url.searchParams.set('role', 'hub');
    url.searchParams.set('fleet', fleet || 'default');
    url.searchParams.set('name', 'android');
    // Browser WebSocket has no custom-header API; the Node relay accepts this parameter.
    url.searchParams.set('token', token);
    this.disconnect();
    const socket = new this.WebSocketClass(url.toString());
    this.socket = socket;
    socket.onmessage = event => {
      if (this.socket !== socket) return;
      let msg; try { msg = JSON.parse(event.data); } catch { return; }
      if (msg.type === 'welcome' || msg.type === 'fleet_peers') this.dispatchEvent(new CustomEvent('peers', { detail: msg.daemons || [] }));
      const channel = this.channels.get(msg.wsId);
      if (channel) {
        if (msg.type === 'ws_opened') channel.dispatchEvent(new Event('open'));
        else if (msg.type === 'ws_msg') {
          const raw = atob(msg.dataBase64 || '');
          const bytes = Uint8Array.from(raw, c => c.charCodeAt(0));
          channel.dispatchEvent(new MessageEvent('message', { data: msg.isBinary ? bytes.buffer : new TextDecoder().decode(bytes) }));
        } else if (msg.type === 'ws_close' || msg.type === 'ws_error') {
          this.channels.delete(msg.wsId);
          channel.dispatchEvent(new Event(msg.type === 'ws_error' ? 'error' : 'close'));
        }
      }
      const pending = this.pending.get(msg.reqId);
      if (!pending) return;
      if (msg.type === 'res_head') { pending.status = msg.status; pending.headers = msg.headers || {}; pending.onPart?.({ type: 'head', status: pending.status, headers: pending.headers }); }
      else if (msg.type === 'res_chunk') {
        try { const binary = atob(msg.chunk); const bytes = Uint8Array.from(binary, c => c.charCodeAt(0)); if (pending.onPart) pending.onPart({ type: 'chunk', bytes }); else pending.chunks.push(bytes); }
        catch { this.pending.delete(msg.reqId); pending.reject(new Error('Invalid relay response')); }
      }
      else if (msg.type === 'res_end') { this.pending.delete(msg.reqId); pending.onPart?.({ type: 'end' }); pending.resolve({ status: pending.status, headers: pending.headers, body: new Blob(pending.chunks) }); }
      else if (msg.type === 'res_error') { this.pending.delete(msg.reqId); pending.reject(new Error(msg.error || 'Relay request failed')); }
    };
    socket.onclose = () => {
      if (this.socket !== socket) return;
      this.socket = null;
      for (const request of this.pending.values()) request.reject(new Error('Relay disconnected'));
      this.pending.clear();
      for (const channel of this.channels.values()) channel.dispatchEvent(new Event('close'));
      this.channels.clear();
      this.dispatchEvent(new Event('disconnected'));
    };
    return new Promise((resolve, reject) => {
      socket.onopen = () => resolve();
      socket.onerror = () => reject(new Error('Unable to connect to relay'));
      socket.addEventListener('close', () => reject(new Error('Relay closed connection before opening')), { once: true });
    });
  }

  openSocket(node, path, protocols = []) {
    if (!this.socket || this.socket.readyState !== 1) throw new Error('Relay disconnected');
    const wsId = `mobile_ws_${++this.nextId}`;
    const channel = new EventTarget();
    const sendMessage = (type, extra = {}) => this.socket.send(JSON.stringify({ type, targetNodeId: node, wsId, ...extra }));
    let sendQueue = Promise.resolve();
    channel.send = data => {
      sendQueue = sendQueue.then(async () => {
        const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data instanceof Blob ? new Uint8Array(await data.arrayBuffer()) : new Uint8Array(data);
        let binary = ''; for (const byte of bytes) binary += String.fromCharCode(byte);
        sendMessage('ws_msg', { isBinary: typeof data !== 'string', dataBase64: btoa(binary) });
      }).catch(() => channel.dispatchEvent(new Event('error')));
    };
    channel.close = () => { if (this.socket?.readyState === 1) sendMessage('ws_close'); this.channels.delete(wsId); };
    this.channels.set(wsId, channel);
    sendMessage('ws_open', { path, protocols });
    return channel;
  }

  request(node, path, { method = 'GET', headers = {}, bodyBase64 = '' } = {}, onPart = null) {
    if (!this.socket || this.socket.readyState !== 1) return Promise.reject(new Error('Relay disconnected'));
    if (!path.startsWith('/') || path.startsWith('//')) return Promise.reject(new Error('Invalid request path'));
    const reqId = `mobile_${++this.nextId}`;
    return new Promise((resolve, reject) => {
      this.pending.set(reqId, { resolve, reject, chunks: [], status: 502, headers: {}, onPart });
      try { this.socket.send(JSON.stringify({ type: 'relay_req', targetNodeId: node, reqId, method, path, headers, bodyBase64 })); }
      catch (error) { this.pending.delete(reqId); reject(error); }
    });
  }

  disconnect() {
    const socket = this.socket;
    this.socket = null;
    for (const request of this.pending.values()) request.reject(new Error('Relay disconnected'));
    this.pending.clear();
    for (const channel of this.channels.values()) channel.dispatchEvent(new Event('close'));
    this.channels.clear();
    if (socket) socket.close();
  }
}
