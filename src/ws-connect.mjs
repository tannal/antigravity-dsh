/**
 * Proxy-aware WebSocket connector (`ws` + HTTP CONNECT tunneling).
 *
 * Node's `ws` library does not honor `HTTP_PROXY` / `HTTPS_PROXY` automatically.
 * This zero-dependency helper respects `NO_PROXY` and tunnels `ws://` / `wss://`
 * through an HTTP CONNECT proxy (e.g., Clash / mihomo on 127.0.0.1:7890).
 */

import http from 'node:http';
import tls from 'node:tls';
import WebSocket from 'ws';

function shouldBypassProxy(hostname) {
  const noProxy = process.env.NO_PROXY || process.env.no_proxy || '';
  if (!noProxy) return false;
  const host = hostname.toLowerCase();
  for (const raw of noProxy.split(',')) {
    const entry = raw.trim().toLowerCase();
    if (!entry) continue;
    if (entry === '*') return true;
    if (entry === host) return true;
    if (entry.startsWith('.') && host.endsWith(entry)) return true;
    if (host.endsWith(`.${entry}`)) return true;
  }
  return false;
}

function getProxyUrl(targetUrl) {
  const parsed = new URL(targetUrl);
  if (shouldBypassProxy(parsed.hostname)) return '';
  if (parsed.protocol === 'wss:' || parsed.protocol === 'https:') {
    return (
      process.env.HTTPS_PROXY ||
      process.env.https_proxy ||
      process.env.HTTP_PROXY ||
      process.env.http_proxy ||
      ''
    );
  }
  return process.env.HTTP_PROXY || process.env.http_proxy || '';
}

/**
 * Opens a WebSocket, automatically tunneling via HTTP CONNECT proxy when configured.
 */
export function connectWebSocket(targetUrl, wsOptions = {}) {
  const proxyRaw = getProxyUrl(targetUrl);
  if (!proxyRaw) {
    return new WebSocket(targetUrl, wsOptions);
  }

  const target = new URL(targetUrl);
  const proxy = new URL(proxyRaw);
  const isTls = target.protocol === 'wss:';
  const targetPort = Number(target.port) || (isTls ? 443 : 80);
  const proxyPort = Number(proxy.port) || 8080;

  const agent = new http.Agent();
  agent.createConnection = (_opts, cb) => {
    const connectReq = http.request({
      host: proxy.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: `${target.hostname}:${targetPort}`,
      headers: {
        Host: `${target.hostname}:${targetPort}`,
        ...(proxy.username
          ? {
              'Proxy-Authorization': `Basic ${Buffer.from(
                `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`,
              ).toString('base64')}`,
            }
          : {}),
      },
    });

    connectReq.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        cb(new Error(`Proxy CONNECT failed with HTTP ${res.statusCode}`));
        return;
      }
      if (isTls) {
        const tlsSocket = tls.connect({
          socket,
          servername: target.hostname,
          rejectUnauthorized: wsOptions.rejectUnauthorized ?? true,
        });
        cb(null, tlsSocket);
      } else {
        cb(null, socket);
      }
    });

    connectReq.on('error', (err) => cb(err));
    connectReq.end();
    return undefined;
  };

  return new WebSocket(targetUrl, { ...wsOptions, agent });
}
