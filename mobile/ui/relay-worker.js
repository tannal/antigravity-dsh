self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
const shim = `<script>(()=>{const NativeWebSocket=window.WebSocket;class RelayWebSocket extends EventTarget{constructor(url,protocols){super();this.url=String(url);this.readyState=0;this.binaryType='blob';this.bufferedAmount=0;this.extensions='';this.protocol='';const ch=parent.openDshSocket(this.url,protocols);this.channel=ch;for(const type of ['open','message','close','error'])ch.addEventListener(type,e=>{if(type==='open')this.readyState=1;if(type==='close'||type==='error')this.readyState=3;const ev=type==='message'?new MessageEvent('message',{data:e.data}):new Event(type);this.dispatchEvent(ev);if(typeof this['on'+type]==='function')this['on'+type](ev)})}send(data){this.channel.send(data)}close(){this.channel.close();this.readyState=3}};Object.assign(RelayWebSocket,{CONNECTING:0,OPEN:1,CLOSING:2,CLOSED:3});window.WebSocket=RelayWebSocket})()<\/script>`;
let bundledAssets;
async function findBundledAsset(path) {
  // Match only content-hashed files: an older/newer daemon can keep serving
  // its own frontend without accidentally using an incompatible local file.
  if (!/^assets\/.*-[A-Za-z0-9_-]{8}\.[A-Za-z0-9]+$/.test(path)) return null;
  try {
    if (!bundledAssets) {
      bundledAssets = fetch(new URL('./bundled-dsh/manifest.json', self.registration.scope))
        .then(response => response.ok ? response.json() : null)
        .then(manifest => new Set(Array.isArray(manifest?.assets) ? manifest.assets : []));
    }
    if (!(await bundledAssets).has(path)) return null;
    const response = await fetch(new URL(`./bundled-dsh/${path}`, self.registration.scope));
    return response.ok ? response : null;
  } catch {
    bundledAssets = null;
    return null;
  }
}
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  const marker = '/dsh/'; const index = url.pathname.indexOf(marker);
  if (url.origin !== self.location.origin || index < 0) return;
  event.respondWith((async () => {
    if (event.request.method === 'GET') {
      const local = await findBundledAsset(url.pathname.slice(index + marker.length));
      if (local) return local;
    }
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const client = clients.find(c => !new URL(c.url).pathname.includes(marker));
    if (!client) return new Response('Relay client unavailable', { status: 503 });
    const request = event.request;
    const body = request.method === 'GET' || request.method === 'HEAD' ? new Uint8Array() : new Uint8Array(await request.arrayBuffer());
    let raw = ''; for (const byte of body) raw += String.fromCharCode(byte);
    return await new Promise(resolve => {
      const channel = new MessageChannel();
      let controller, htmlChunks = null, headers, status, started = false;
      const startedAt = performance.now();
      // Do not log the path, query string, headers, or body: they may contain
      // workspace names and credentials. The category is enough for triage.
      const path = url.pathname.slice(index + marker.length - 1) + url.search;
      const category = /^\/plugins\/\?\?[^&]+\/client\.js&rev=[\w-]+$/.test(path) ? 'plugin' :
        url.pathname.includes('/assets/') ? 'asset' : url.pathname.includes('/api/') ? 'api' : 'document';
      const timer = setTimeout(() => { if (!started) { console.warn('[relay]', 'timeout', category, Math.round(performance.now() - startedAt)); started = true; resolve(new Response('Relay request timed out', {status: 504})); channel.port1.close(); } }, 30000);
      channel.port1.onmessage = e => {
        const part = e.data;
        if (part.type === 'head') {
          const elapsed = Math.round(performance.now() - startedAt);
          if (elapsed >= 3000) console.warn('[relay]', 'slow-response-head', category, elapsed, part.status);
          headers = new Headers(part.headers); status = part.status;
          const relayGzip = headers.get('x-agy-content-encoding') === 'gzip';
          headers.delete('x-agy-content-encoding');
          headers.delete('content-encoding'); headers.delete('content-length');
          if ([204, 205, 304].includes(status)) { started = true; clearTimeout(timer); resolve(new Response(null, {status, headers})); }
          else if ((headers.get('content-type') || '').includes('text/html')) htmlChunks = [];
          else {
            const incoming = new ReadableStream({start(c) { controller = c; }});
            const stream = relayGzip ? incoming.pipeThrough(new DecompressionStream('gzip')) : incoming;
            started = true; clearTimeout(timer); resolve(new Response(stream, {status, headers}));
          }
        } else if (part.type === 'chunk') {
          if (htmlChunks) htmlChunks.push(part.bytes); else if (controller) controller.enqueue(part.bytes);
        } else if (part.type === 'end') {
          clearTimeout(timer);
          if (htmlChunks && !started) {
            const blob = new Blob(htmlChunks); started = true;
            blob.text().then(html => resolve(new Response(html.replace(/<head([^>]*)>/i, `<head$1>${shim}`), {status, headers})));
          } else if (controller) controller.close();
          else if (!started) { started = true; resolve(new Response(null, {status: status || 502, headers})); }
          channel.port1.close();
        } else if (part.type === 'error') {
          clearTimeout(timer);
          if (controller) controller.error(new Error(part.error));
          else if (!started) { started = true; resolve(new Response(part.error, {status: 502})); }
          channel.port1.close();
        }
      };
      const relayHeaders = Object.fromEntries(request.headers);
      const compressible = (request.method === 'GET' && (category === 'asset' || category === 'plugin')) ||
        (request.method === 'POST' && path === '/api/session/page');
      if (compressible && typeof DecompressionStream === 'function') relayHeaders['x-agy-accept-encoding'] = 'gzip';
      client.postMessage({ type: 'relay-fetch', path, options: { method: request.method, headers: relayHeaders, bodyBase64: btoa(raw) } }, [channel.port2]);
    });
  })());
});
