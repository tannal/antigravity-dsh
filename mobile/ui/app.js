import { PluginCache } from './plugin-cache.js';
import { RelayClient } from './relay.js';

const client = new RelayClient();
const $ = id => document.getElementById(id);
let selectedNode = '';
let plugins = new PluginCache();
let registration;

const storage = (() => { try { return window.localStorage; } catch { return null; } })();

// The Tauri shell serves this page from a fixed loopback port, so this origin
// (and therefore localStorage) is stable across launches. The token lives in
// the app-private WebView profile; it is never written to the relay URL or logs.
function loadConnection() {
  const server = storage?.getItem('relay-address') || '';
  const fleet = storage?.getItem('relay-fleet') || '';
  const token = storage?.getItem('relay-token') || '';
  const e2eeKey = storage?.getItem('relay-e2ee-key') || '';
  return server || token ? { server, fleet, token, e2eeKey } : null;
}

function saveConnection(connection) {
  if (!storage) return;
  storage.setItem('relay-address', connection.server);
  storage.setItem('relay-fleet', connection.fleet);
  storage.setItem('relay-token', connection.token);
  if (connection.e2eeKey) storage.setItem('relay-e2ee-key', connection.e2eeKey);
  else storage.removeItem('relay-e2ee-key');
}

function forgetConnection() {
  storage?.removeItem('relay-address');
  storage?.removeItem('relay-fleet');
  storage?.removeItem('relay-token');
  storage?.removeItem('relay-e2ee-key');
  plugins = new PluginCache();
  client.disconnect();
  document.body.classList.remove('dsh-open');
  $('dsh').hidden = true;
  $('dsh').removeAttribute('src');
  $('server').value = '';
  $('fleet').value = 'default';
  $('token').value = '';
  if ($('e2eeKey')) $('e2eeKey').value = '';
  $('connection').hidden = false;
  $('warning').hidden = true;
  $('status').textContent = '已清除保存的连接信息';
}

function fillForm(saved) {
  if (!saved) return false;
  $('server').value = saved.server || '';
  $('fleet').value = saved.fleet || 'default';
  $('token').value = saved.token || '';
  if ($('e2eeKey')) $('e2eeKey').value = saved.e2eeKey || '';
  return Boolean(saved.server);
}

async function ensureRelayWorker() {
  if (!('serviceWorker' in navigator)) throw new Error('当前 WebView 不支持本地请求转发');
  registration = await navigator.serviceWorker.register('./relay-worker.js', { scope: './' });
  await navigator.serviceWorker.ready;
  if (!navigator.serviceWorker.controller) {
    // `clients.claim()` activates the worker for the current page as well; wait
    // for the event instead of asking the user to restart the app.
    await new Promise(resolve => {
      const done = () => {
        clearTimeout(timer);
        navigator.serviceWorker.removeEventListener('controllerchange', done);
        resolve();
      };
      const timer = setTimeout(done, 3000);
      navigator.serviceWorker.addEventListener('controllerchange', done);
    });
  }
  if (!navigator.serviceWorker.controller) throw new Error('请求转发器尚未就绪，请重试');
}

async function connect({ auto = false } = {}) {
  const server = $('server').value.trim();
  const fleet = $('fleet').value.trim() || 'default';
  const token = $('token').value;
  const e2eeKey = $('e2eeKey')?.value.trim() || '';
  if (!server) throw new Error('请输入 Relay 地址');
  if (!token) throw new Error('请输入 Relay Token');
  $('warning').hidden = false;

  $('status').textContent = '正在建立加密连接…';
  await ensureRelayWorker();
  plugins = new PluginCache();
  await client.connect(server, fleet, token, e2eeKey);
  saveConnection({ server, fleet, token, e2eeKey });
  $('status').textContent = '🔒 已连接 Relay（E2EE），等待设备…';
  $('connection').hidden = true;
  return true;
}

$('settings').onclick = () => {
  if (document.body.classList.contains('dsh-open')) {
    document.body.classList.remove('dsh-open');
    $('dsh').hidden = true;
    $('connection').hidden = false;
  } else {
    $('connection').hidden = !$('connection').hidden;
  }
};

$('connection').onsubmit = async e => {
  e.preventDefault();
  try { await connect(); }
  catch (err) { $('status').textContent = err.message; }
};

$('forget').onclick = () => {
  if (!confirm('清除本机保存的 Relay 地址、Fleet 和 Token？')) return;
  forgetConnection();
};

client.addEventListener('peers', event => {
  $('nodes').replaceChildren(...event.detail.map(peer => {
    const option = document.createElement('option');
    option.value = peer.id;
    option.textContent = peer.name;
    return option;
  }));
  $('status').textContent = event.detail.length ? `已连接，在线设备 ${event.detail.length} 台` : '已连接，暂无在线设备';
});

client.addEventListener('disconnected', () => {
  plugins = new PluginCache();
  $('status').textContent = 'Relay 已断开，请重新连接';
  $('connection').hidden = false;
});

$('open').onclick = () => {
  selectedNode = $('nodes').value;
  if (!selectedNode) { $('status').textContent = '请选择在线设备'; return; }
  if (!navigator.serviceWorker.controller) { $('status').textContent = '请求转发器尚未就绪，请再次点击“连接”'; return; }
  document.body.classList.add('dsh-open');
  $('dsh').hidden = false;
  $('dsh').src = './dsh/';
};

navigator.serviceWorker?.addEventListener('message', async event => {
  if (event.data?.type !== 'relay-fetch' || !event.ports[0]) return;
  try {
    const { path, options } = event.data;
    await plugins.request(client, selectedNode, path, options, part => event.ports[0].postMessage(part));
  } catch (err) {
    event.ports[0].postMessage({ type: 'error', error: err.message });
  }
});

window.openDshSocket = (url, protocols) => {
  const parsed = new URL(url, location.href);
  let path = parsed.pathname + parsed.search;
  if (path.startsWith('/dsh/')) path = path.slice(4);
  return client.openSocket(selectedNode, path, typeof protocols === 'string' ? [protocols] : protocols || []);
};

const saved = loadConnection();
if (fillForm(saved)) {
  $('status').textContent = saved.token ? '已加载保存的连接信息' : '已加载保存的地址，请输入 Token';
  // Credentials are saved explicitly by the user, so reconnect on launch. The
  // warning banner stays visible for plain WS/HTTP relays.
  if (saved.token) {
    connect({ auto: true }).catch(err => { $('status').textContent = err.message; });
  }
} else {
  $('status').textContent = '请输入 Relay 地址';
}
