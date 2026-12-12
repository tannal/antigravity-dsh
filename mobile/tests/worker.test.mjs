import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { gzipSync } from 'node:zlib';

test('worker negotiates and decompresses streamed DSH assets', async () => {
  const source = await readFile(new URL('../ui/relay-worker.js', import.meta.url), 'utf8');
  const listeners = {};
  let advertised;
  const client = { url: 'http://localhost/', postMessage(message, ports) {
    advertised = message.options.headers['x-agy-accept-encoding'];
    const port = ports[0];
    port.postMessage({ type: 'head', status: 200, headers: { 'content-type': 'application/javascript', 'x-agy-content-encoding': 'gzip' } });
    port.postMessage({ type: 'chunk', bytes: new Uint8Array(gzipSync('console.log("hello");')) });
    port.postMessage({ type: 'end' });
  }};
  const self = { location: new URL('http://localhost/'), clients: { matchAll: async () => [client] }, addEventListener(type, cb) { listeners[type] = cb; } };
  runInNewContext(source, { self, URL, Response, Request, Headers, Uint8Array, MessageChannel, ReadableStream, DecompressionStream, Blob, setTimeout, clearTimeout, performance, console, btoa });
  let result;
  listeners.fetch({ request: new Request('http://localhost/dsh/assets/index.js'), respondWith(p) { result = p; } });
  const response = await result;
  assert.equal(advertised, 'gzip');
  assert.equal(response.headers.has('x-agy-content-encoding'), false);
  assert.equal(await response.text(), 'console.log("hello");');
});
