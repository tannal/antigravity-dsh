import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { DSH_BIN, PATCH_PATH, ensureBrandPatch } from '../src/dsh-runner.mjs';
import { reply } from './fixture.mjs';

const here = import.meta.dirname;
const listen = async (server) => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
};

async function body(req, max) {
  const parts = [];
  let total = 0;
  for await (const part of req) {
    total += part.length;
    if (total > max) throw new Error('Payload too large');
    parts.push(part);
  }
  return Buffer.concat(parts).toString('utf8');
}

function send(res, data, type = 'application/json', status = 200) {
  res.writeHead(status, {
    'Content-Type': type,
    'Content-Length': Buffer.byteLength(data),
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
  });
  res.end(data);
}

// Each launch owns one DSH session. Only completed sessions can be resumed.
function runTurn(prompt, session, work, env, brand) {
  const args = [
    DSH_BIN,
    'headless',
    '--patch',
    PATCH_PATH,
    '--patch',
    brand,
    '--permission-mode',
    'read-only',
    '--json',
  ];
  if (session) args.push('--session-id', session);
  const child = spawn(process.execPath, [...args, '-'], {
    cwd: work,
    env,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const events = [];
  const id = randomUUID();
  let final,
    stopped = false,
    done = false,
    wake;
  function emit(event) {
    events.push(event);
    wake?.();
  }
  function stop() {
    if (done || stopped) return;
    stopped = true;
    child.kill('SIGTERM');
    setTimeout(() => {
      if (!done) child.kill('SIGKILL');
    }, 2000).unref();
  }
  const timeout = setTimeout(stop, 120000);
  const lines = createInterface({ input: child.stdout });
  lines.on('line', (line) => {
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      stop();
      return;
    }
    // No raw diagnostics, working directory, reasoning, or file contents.
    switch (e.type) {
      case 'session':
        emit({ type: 'session', id: e.sessionId });
        break;
      case 'tool_call':
        emit({ type: 'tool', name: e.tool, file: e.input?.file_path ?? '' });
        break;
      case 'tool_result':
        emit({ type: 'result', status: e.status });
        break;
      case 'final':
        final = e;
        break;
    }
  });
  const finished = new Promise((resolve) => {
    child.on('error', () => {
      final = undefined;
    });
    child.once('close', (code) => {
      clearTimeout(timeout);
      done = true;
      const ok = !stopped && code === 0 && final?.reason?.kind === 'completed';
      emit(
        ok
          ? { type: 'answer', text: final.text }
          : { type: 'error', text: stopped ? 'Turn stopped.' : 'DSH could not complete this turn.' },
      );
      resolve(ok ? final.sessionId : session);
    });
  });
  child.stdin.on('error', () => {});
  child.stdin.end(prompt);
  return {
    id,
    stop,
    finished,
    get done() {
      return done;
    },
    async poll(cursor) {
      if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > events.length || wake) return null;
      if (cursor === events.length && !done) {
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 10000);
          wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
        wake = undefined;
      }
      return { id, events: events.slice(cursor), cursor: events.length, done };
    },
  };
}

export async function startBridge({ live = false } = {}) {
  if (live && !process.env.DEEPSEEK_API_KEY) throw new Error('Set DEEPSEEK_API_KEY for --live');
  const html = (await readFile(path.join(here, 'public/index.html'), 'utf8'))
    .replace('{{MODEL}}', live ? 'DeepSeek API' : 'Scripted model')
    .replace(
      '{{NOTICE}}',
      live
        ? 'Live requests may incur API charges. Temporary sample workspace.'
        : 'Offline demo. DSH reads a temporary copy of brief.md.',
    );
  const wasm = await readFile(path.join(here, 'public/chat.wasm'));
  const home = await mkdtemp(path.join(tmpdir(), 'antigravity-servo-'));
  const work = await mkdtemp(path.join(home, 'workspace-'));
  await copyFile(path.join(here, 'brief.md'), path.join(work, 'brief.md'));
  const brand = ensureBrandPatch(home);
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    DSH_HOME: home,
    LANG: 'C.UTF-8',
    DEEPSEEK_API_KEY: live ? process.env.DEEPSEEK_API_KEY : 'offline',
  };
  let fixture;
  if (!live) {
    fixture = createServer(async (req, res) => {
      if (req.method !== 'POST' || req.url !== '/v1/messages') return send(res, '{}', undefined, 404);
      try {
        send(res, reply(JSON.parse(await body(req, 4_000_000))), 'text/event-stream');
      } catch {
        send(res, '{}', undefined, 400);
      }
    });
    env.DEEPSEEK_BASE_URL = await listen(fixture);
  }

  let current, session;
  const prefix = '/' + randomUUID() + '/';
  const server = createServer(async (req, res) => {
    const fail = (status) => send(res, '{}', undefined, status);
    if (
      req.headers.host !== server.address()?.address + ':' + server.address()?.port ||
      !req.url.startsWith(prefix)
    )
      return fail(404);
    const route = req.url.slice(prefix.length);
    if (req.method === 'GET' && !route) return send(res, html, 'text/html; charset=utf-8');
    if (req.method === 'GET' && route === 'chat.wasm') return send(res, wasm, 'application/wasm');
    if (req.headers['x-servo-dsh'] !== '1') return fail(403);
    try {
      if (req.method === 'POST' && route === 'turn') {
        const prompt = (await body(req, 8192)).trim();
        if (!prompt) return fail(400);
        if (current && !current.done) return fail(409);
        current = runTurn(prompt, session, work, env, brand);
        current.finished.then((next) => {
          session = next;
        });
        return send(res, JSON.stringify({ id: current.id, cursor: 0, events: [], done: false }));
      }
      if (!current) return fail(404);
      if (req.method === 'POST' && route === 'stop/' + current.id) {
        current.stop();
        return send(res, '{}');
      }
      const [action, id, offset] = route.split('/');
      if (req.method === 'GET' && action === 'events' && id === current.id) {
        const batch = await current.poll(Number(offset));
        return batch ? send(res, JSON.stringify(batch)) : fail(409);
      }
      fail(404);
    } catch {
      fail(400);
    }
  });
  const url = (await listen(server)) + prefix;
  return {
    url,
    async close() {
      server.close();
      current?.stop();
      await current?.finished;
      fixture?.close();
      await rm(home, { recursive: true, force: true });
    },
  };
}
