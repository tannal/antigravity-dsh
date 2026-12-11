import { RelayClient } from './relay.js';
const client = new RelayClient();
const $ = id => document.getElementById(id);
let selectedNode = '';
let registration;
$('server').value = localStorage.getItem('relay-address') || '';
$('fleet').value = localStorage.getItem('relay-fleet') || 'default';
$('settings').onclick = () => { if (document.body.classList.contains('dsh-open')) { document.body.classList.remove('dsh-open'); $('dsh').hidden = true; } else $('connection').hidden = !$('connection').hidden; };
$('connection').onsubmit = async e => {
  e.preventDefault();
  const server = $('server').value.trim();
  if (/^(ws|http):\/\//i.test(server) && !confirm('WS 连接未加密，Token 和对话内容可能被读取。仍然连接？')) return;
  try {
    $('status').textContent = '正在连接…';
    if (!('serviceWorker' in navigator)) throw new Error('当前 WebView 不支持本地请求转发');
    registration = await navigator.serviceWorker.register('./relay-worker.js', { scope: './' });
    await navigator.serviceWorker.ready;
    await client.connect(server, $('fleet').value.trim(), $('token').value);
    localStorage.setItem('relay-address', server); localStorage.setItem('relay-fleet', $('fleet').value.trim());
    $('token').value = ''; $('status').textContent = '已连接 Relay，等待设备…'; $('connection').hidden = true;
  } catch (err) { $('status').textContent = err.message; }
};
client.addEventListener('peers', event => {
  $('nodes').replaceChildren(...event.detail.map(peer => { const o = document.createElement('option'); o.value = peer.id; o.textContent = peer.name; return o; }));
  $('status').textContent = event.detail.length ? `已连接，在线设备 ${event.detail.length} 台` : '已连接，暂无在线设备';
});
client.addEventListener('disconnected', () => { $('status').textContent = 'Relay 已断开，请重新连接'; });
$('open').onclick = () => {
  selectedNode = $('nodes').value;
  if (!selectedNode) { $('status').textContent = '请选择在线设备'; return; }
  if (!navigator.serviceWorker.controller) { $('status').textContent = '请重启 App 后重试，等待请求转发器生效'; return; }
  document.body.classList.add('dsh-open'); $('dsh').hidden = false; $('dsh').src = './dsh/';
};
navigator.serviceWorker?.addEventListener('message', async event => {
  if (event.data?.type !== 'relay-fetch' || !event.ports[0]) return;
  try {
    await client.request(selectedNode, event.data.path, event.data.options, part => event.ports[0].postMessage(part));
  } catch (err) { event.ports[0].postMessage({ type: 'error', error: err.message }); }
});
window.openDshSocket = (url, protocols) => {
  const parsed = new URL(url, location.href);
  let path = parsed.pathname + parsed.search;
  if (path.startsWith('/dsh/')) path = path.slice(4);
  return client.openSocket(selectedNode, path, typeof protocols === 'string' ? [protocols] : protocols || []);
};
