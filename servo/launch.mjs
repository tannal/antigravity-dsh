import { spawn } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import { startBridge } from './bridge.mjs';

const servo =
  process.env.SERVO || path.resolve(import.meta.dirname, '../../servo-wasm/target/debug/servoshell');
const bridge = await startBridge({ live: process.argv.includes('--live') });
const { DEEPSEEK_API_KEY, ...env } = process.env;
const window = spawn(servo, ['--window-size=1180x870', bridge.url], { env, stdio: 'inherit' });
for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => window.kill(signal));
try {
  const [code] = await once(window, 'exit');
  process.exitCode = code ?? 1;
} finally {
  await bridge.close();
}
