import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { startRelayServer } from '../../src/relay.mjs';
import { startRemoteDaemon } from '../../src/daemon.mjs';
import { RelayClient } from '../ui/relay.js';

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
    assert.match(await response.body.text(), /<html/i);
    const channel = client.openSocket('mobile-node', '/api/remote.mux');
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('DSH WebSocket timed out')), 5000);
      channel.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      channel.addEventListener('error', () => { clearTimeout(timer); reject(new Error('DSH WebSocket error')); }, { once: true });
    });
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
