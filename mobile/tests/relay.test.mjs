import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { startRelayServer } from '../../src/relay.mjs';
import { handleTunneledHttpRequest, startRemoteDaemon } from '../../src/daemon.mjs';
import { createServer } from 'node:http';
import { gunzipSync } from 'node:zlib';
import { PluginCache } from '../ui/plugin-cache.js';
import { RelayClient } from '../ui/relay.js';

test('large responses do not queue all chunks ahead of other requests', { timeout: 10000 }, async () => {
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    res.end(req.url === '/large' ? Buffer.alloc(1024 * 1024, 97) : 'small');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const order = [];
  let active = 0;
  let maxActive = 0;
  let firstChunk;
  const started = new Promise(resolve => { firstChunk = resolve; });
  const transport = {
    readyState: WebSocket.OPEN,
    async send(data) {
      const msg = JSON.parse(data);
      active++;
      maxActive = Math.max(maxActive, active);
      order.push(`${msg.reqId}:${msg.type}`);
      if (msg.reqId === 'large' && msg.type === 'res_chunk') firstChunk();
      await new Promise(resolve => setTimeout(resolve, 8));
      active--;
    },
  };
  const dsh = { origin: `http://127.0.0.1:${server.address().port}` };
  try {
    const large = handleTunneledHttpRequest(transport, dsh, { reqId: 'large', method: 'GET', path: '/large' });
    await started;
    const small = handleTunneledHttpRequest(transport, dsh, { reqId: 'small', method: 'GET', path: '/small' });
    await Promise.all([large, small]);
    assert.ok(order.indexOf('small:res_head') < order.indexOf('large:res_end'));
    assert.ok(maxActive <= 2, `each request should have at most one send in flight, saw ${maxActive}`);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('mobile client fetches actual DSH UI via Node relay and daemon', { timeout: 30000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-mobile-test-'));
  const relay = await startRelayServer({ host: '127.0.0.1', port: 0, token: 'test-token', quiet: true });
  const client = new RelayClient(WebSocket);
  let daemon;
  try {
    daemon = await startRemoteDaemon({ name: 'mobile-node', relay: relay.wsUrl, fleet: 'integration', token: 'test-token', port: 0, dshHome: dir, quiet: true });
    await new Promise(resolve => setTimeout(resolve, 1500));
    const peers = new Promise(resolve => client.addEventListener('peers', event => resolve(event.detail), { once: true }));
    await client.connect(relay.wsUrl, 'integration', 'test-token');
    const nodes = await peers;
    assert.ok(nodes.some(node => node.id === 'mobile-node'));
    const response = await client.request('mobile-node', '/');
    assert.equal(response.status, 200);
    const html = await response.body.text();
    assert.match(html, /<html/i);
    const asset = html.match(/(?:src|href)=["'](?:\.\/|\/)?(assets\/[^"']+\.js)["']/)?.[1];
    assert.ok(asset, 'DSH frontend exposes a JavaScript asset');
    const original = await client.request('mobile-node', `/${asset}`);
    const compressed = await client.request('mobile-node', `/${asset}`, { headers: { 'x-agy-accept-encoding': 'gzip' } });
    const originalBytes = Buffer.from(await original.body.arrayBuffer());
    const compressedBytes = Buffer.from(await compressed.body.arrayBuffer());
    assert.equal(compressed.headers['x-agy-content-encoding'], 'gzip');
    assert.deepEqual(gunzipSync(compressedBytes), originalBytes);
    assert.ok(compressedBytes.length < originalBytes.length / 2, 'JavaScript should compress significantly');
    const bundle = html.match(/(?:src|href)=["'](?:\.\/|\/)?(plugins\/\?\?[^"']+)["']/)?.[1];
    assert.ok(bundle);
    const path = '/' + bundle.replaceAll('&amp;', '&');
    const cache = new PluginCache();
    const options = { method: 'GET', headers: { 'x-agy-accept-encoding': 'gzip' } };
    const first = [];
    await cache.request(client, 'mobile-node', path, options, part => first.push(part));
    assert.equal(first[0].headers['x-agy-content-encoding'], 'gzip');
    const decoded = gunzipSync(Buffer.concat(first.filter(p => p.type === 'chunk').map(p => p.bytes)));
    assert.ok(decoded.length > cache.size && cache.size > 0);
    const before = client.nextId;
    const replay = [];
    await cache.request(client, 'mobile-node', path, options, part => replay.push(part));
    assert.equal(client.nextId, before);
    assert.deepEqual(replay, first);
    await assert.rejects(cache.request(client, 'other', path, options, () => {}), /offline/);
    const channel = client.openSocket('mobile-node', '/api/remote.mux');
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('DSH WebSocket timed out')), 5000);
      channel.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      channel.addEventListener('error', () => { clearTimeout(timer); reject(new Error('DSH WebSocket error')); }, { once: true });
    });
    // A large echoed correlation ID forces a compressed opening frame. A
    // second small frame must not overtake asynchronous decompression.
    const ids = ['x'.repeat(4096), 'short'];
    const frames = [];
    const delivered = new Promise((resolve, reject) => {
      channel.addEventListener('message', e => {
        frames.push(JSON.parse(e.data));
        if (frames.length === ids.length) resolve();
      });
      channel.addEventListener('error', () => reject(new Error('mux decoding failed')));
    });
    for (const streamId of ids) {
      channel.send(JSON.stringify({ type: 'open', streamId, endpoint: '$events', payload: { args: {} } }));
    }
    await delivered;
    assert.deepEqual(frames.map(f => f.streamId), ids);
    channel.close();
  } finally { client.disconnect(); if (daemon) await daemon.stop(); await relay.stop(); await rm(dir, { recursive: true, force: true }); }
});

test('mobile adapter forwards response chunks before the response ends', { timeout: 10000 }, async () => {
  const relay = await startRelayServer({ host: '127.0.0.1', port: 0, token: 'test-token', quiet: true });
  const daemon = new WebSocket(`${relay.wsUrl}/ws/relay?role=daemon&fleet=stream&name=mock-node&token=test-token`);
  const client = new RelayClient(WebSocket);
  try {
    await new Promise((resolve, reject) => { daemon.once('open', resolve); daemon.once('error', reject); });
    daemon.on('message', raw => {
      const msg = JSON.parse(raw);
      if (msg.type !== 'relay_req') return;
      const route = { toHubId: msg.fromHubId, reqId: msg.reqId };
      daemon.send(JSON.stringify({ type: 'res_head', ...route, status: 200, headers: { 'content-type': 'text/event-stream' } }));
      daemon.send(JSON.stringify({ type: 'res_chunk', ...route, chunk: Buffer.from('one').toString('base64') }));
      setTimeout(() => daemon.send(JSON.stringify({ type: 'res_end', ...route })), 150);
    });
    await client.connect(relay.wsUrl, 'stream', 'test-token');
    const parts = [];
    let finished = false;
    await client.request('mock-node', '/events', {}, part => { if (part.type === 'chunk') { assert.equal(finished, false); parts.push(new TextDecoder().decode(part.bytes)); } if (part.type === 'end') finished = true; });
    assert.deepEqual(parts, ['one']); assert.equal(finished, true);
  } finally { client.disconnect(); daemon.close(); await relay.stop(); }
});

test('mobile adapter relays bidirectional WebSocket messages', { timeout: 10000 }, async () => {
  const relay = await startRelayServer({ host: '127.0.0.1', port: 0, token: 'test-token', quiet: true });
  const daemon = new WebSocket(`${relay.wsUrl}/ws/relay?role=daemon&fleet=sockets&name=mock-node&token=test-token`);
  const client = new RelayClient(WebSocket);
  try {
    await new Promise((resolve, reject) => { daemon.once('open', resolve); daemon.once('error', reject); });
    daemon.on('message', raw => {
      const msg = JSON.parse(raw);
      if (msg.type === 'ws_open') daemon.send(JSON.stringify({ type: 'ws_opened', wsId: msg.wsId, toHubId: msg.fromHubId }));
      if (msg.type === 'ws_msg') daemon.send(JSON.stringify({ type: 'ws_msg', wsId: msg.wsId, toHubId: msg.fromHubId, dataBase64: msg.dataBase64, isBinary: msg.isBinary }));
    });
    await client.connect(relay.wsUrl, 'sockets', 'test-token');
    const channel = client.openSocket('mock-node', '/api/remote.mux');
    const received = new Promise((resolve, reject) => { channel.addEventListener('open', () => channel.send('hello'), {once:true}); channel.addEventListener('message', e => resolve(e.data), {once:true}); channel.addEventListener('error', () => reject(new Error('channel failed')), {once:true}); });
    assert.equal(await received, 'hello'); channel.close();
  } finally { client.disconnect(); daemon.close(); await relay.stop(); }
});

test('mobile narrows only ordinary initial session follows', async () => {
  const client = new RelayClient(WebSocket);
  client.socket = { readyState: 1 };
  const sent = [];
  client._sendToNode = async (_, msg) => {
    if (msg.type === 'ws_msg') sent.push(JSON.parse(Buffer.from(msg.dataBase64, 'base64')));
  };
  const open = (fields = {}) => ({
    type: 'open', endpoint: 'session/follow', streamId: '1',
    payload: { args: { request: { maxMessages: 500, turnWindow: { minMessages: 50, minTurns: 2 }, ...fields } } },
  });
  const mux = client.openSocket('mock', '/api/remote.mux');
  const originals = [open({ beforeSeq: 45 }), open({ maxMessages: 90 }), { ...open(), endpoint: 'other' }];
  for (const frame of [open(), ...originals]) mux.send(JSON.stringify(frame));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(sent, [open({ maxMessages: 16, turnWindow: { minMessages: 8, minTurns: 1 } }), ...originals]);
});
