// One instance per Relay connection. Keep the compressed bytes in memory only.
export class PluginCache {
  entries = new Map();
  size = 0;
  limit = 8 * 1024 * 1024;

  async request(client, node, path, options, emit) {
    const headers = options.headers || {};
    if (options.method !== 'GET' || !/^\/plugins\/\?\?[^&]+\/client\.js&rev=[\w-]+$/.test(path) ||
        headers.range || headers['x-agy-accept-encoding'] !== 'gzip' || client.socket?.readyState !== 1) {
      return client.request(node, path, options, emit);
    }
    const key = JSON.stringify([node, client.peers.get(node)?.e2eePub, path]);
    const cached = this.entries.get(key);
    if (cached) {
      for (const part of cached.parts) emit(part);
      return;
    }

    let parts = null;
    let size = 0;
    await client.request(node, path, options, part => {
      emit(part);
      if (part.type === 'head' && part.status === 200) {
        const policy = part.headers['cache-control'] || '';
        if (part.headers['x-agy-content-encoding'] === 'gzip' &&
            /\bimmutable\b/i.test(policy) && !/no-store|no-cache|private/i.test(policy)) parts = [part];
      } else if (parts) {
        if (part.type === 'chunk') size += part.bytes.byteLength;
        if (size > this.limit) parts = null;
        else parts.push(part);
      }
    });
    if (!parts || !size || parts.at(-1).type !== 'end' || this.entries.has(key)) return;
    while (this.size + size > this.limit) {
      const oldest = this.entries.keys().next().value;
      this.size -= this.entries.get(oldest).size;
      this.entries.delete(oldest);
    }
    this.entries.set(key, { parts, size });
    this.size += size;
  }
}
