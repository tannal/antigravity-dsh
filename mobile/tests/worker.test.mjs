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

test('worker serves matching hashed assets locally and falls back for other versions', async () => {
  const source = await readFile(new URL('../ui/relay-worker.js', import.meta.url), 'utf8');
  const listeners = {};
  const fetched = [];
  let forwarded = 0;
  const client = { url: 'http://localhost/', postMessage(message, ports) {
    forwarded++;
    const port = ports[0];
    port.postMessage({ type: 'head', status: 200, headers: { 'content-type': 'application/javascript' } });
    port.postMessage({ type: 'chunk', bytes: new TextEncoder().encode('remote') });
    port.postMessage({ type: 'end' });
  }};
  const self = { location: new URL('http://localhost/'), registration: { scope: 'http://localhost/' }, clients: { matchAll: async () => [client] }, addEventListener(type, cb) { listeners[type] = cb; } };
  const fakeFetch = async url => {
    fetched.push(new URL(url).pathname);
    if (new URL(url).pathname.endsWith('/manifest.json')) return Response.json({ assets: ['assets/index-Abcd1234.js'] });
    return new Response('local', { status: 200 });
  };
  runInNewContext(source, { self, fetch: fakeFetch, URL, Response, Request, Headers, Uint8Array, MessageChannel, ReadableStream, DecompressionStream, Blob, setTimeout, clearTimeout, performance, console, btoa });
  async function request(path) {
    let result;
    listeners.fetch({ request: new Request(`http://localhost/dsh/${path}`), respondWith(p) { result = p; } });
    return await (await result).text();
  }
  assert.equal(await request('assets/index-Abcd1234.js'), 'local');
  assert.equal(forwarded, 0);
  assert.deepEqual(fetched, ['/bundled-dsh/manifest.json', '/bundled-dsh/assets/index-Abcd1234.js']);
  assert.equal(await request('assets/index-Different.js'), 'remote');
  assert.equal(await request('api/workspaceFiles/read'), 'remote');
  assert.equal(forwarded, 2);
});
