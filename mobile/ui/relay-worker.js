self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
const shim = `<script>(()=>{const NativeWebSocket=window.WebSocket;class RelayWebSocket extends EventTarget{constructor(url,protocols){super();this.url=String(url);this.readyState=0;this.binaryType='blob';this.bufferedAmount=0;this.extensions='';this.protocol='';const ch=parent.openDshSocket(this.url,protocols);this.channel=ch;for(const type of ['open','message','close','error'])ch.addEventListener(type,e=>{if(type==='open')this.readyState=1;if(type==='close'||type==='error')this.readyState=3;const ev=type==='message'?new MessageEvent('message',{data:e.data}):new Event(type);this.dispatchEvent(ev);if(typeof this['on'+type]==='function')this['on'+type](ev)})}send(data){this.channel.send(data)}close(){this.channel.close();this.readyState=3}};Object.assign(RelayWebSocket,{CONNECTING:0,OPEN:1,CLOSING:2,CLOSED:3});window.WebSocket=RelayWebSocket})()<\/script>`;
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  const marker = '/dsh/'; const index = url.pathname.indexOf(marker);
  if (url.origin !== self.location.origin || index < 0) return;
  event.respondWith((async () => {
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const client = clients.find(c => !new URL(c.url).pathname.includes(marker));
    if (!client) return new Response('Relay client unavailable', { status: 503 });
    const request = event.request;
    const body = request.method === 'GET' || request.method === 'HEAD' ? new Uint8Array() : new Uint8Array(await request.arrayBuffer());
    let raw = ''; for (const byte of body) raw += String.fromCharCode(byte);
    return await new Promise(resolve => {
      const channel = new MessageChannel();
      let controller, htmlChunks = null, headers, status, started = false;
      const timer = setTimeout(() => { if (!started) { started = true; resolve(new Response('Relay request timed out', {status: 504})); } }, 30000);
      channel.port1.onmessage = e => {
        const part = e.data;
        if (part.type === 'head') {
          headers = new Headers(part.headers); status = part.status;
          headers.delete('content-encoding'); headers.delete('content-length');
          if ([204, 205, 304].includes(status)) { started = true; clearTimeout(timer); resolve(new Response(null, {status, headers})); }
          else if ((headers.get('content-type') || '').includes('text/html')) htmlChunks = [];
          else {
            const stream = new ReadableStream({start(c) { controller = c; }});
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
      client.postMessage({ type: 'relay-fetch', path: url.pathname.slice(index + marker.length - 1) + url.search, options: { method: request.method, headers: Object.fromEntries(request.headers), bodyBase64: btoa(raw) } }, [channel.port2]);
    });
  })());
});
