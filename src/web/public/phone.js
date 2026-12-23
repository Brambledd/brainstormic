import { renderSVG } from './qr.js';

const host = document.querySelector('#host');
const status = document.querySelector('#status');
const qr = document.querySelector('#qr');
const pair = document.querySelector('#pair');
const revoke = document.querySelector('#revoke');
let deadline;
let current;

async function update(action) {
  const request = new AbortController();
  current?.abort();
  current = request;
  try {
    const response = await fetch('/' + action, { method: 'POST', signal: request.signal });
    if (!response.ok) throw Error();
    const data = await response.json();
    if (current !== request) return;
    host.textContent = data.address;
    document.querySelector('#room').href = 'http://' + data.address + '/';
    if (data.payload) {
      deadline = data.expires;
      qr.innerHTML = renderSVG(data.payload, { border: 4 });
    }
    const pending = data.expires > Date.now();
    if (!pending || deadline !== data.expires) qr.replaceChildren();
    status.textContent = qr.firstChild
      ? '请在 ' + new Date(deadline).toLocaleTimeString() + ' 前扫码，仅可使用一次'
      : data.paired ? '已授权一台手机' : pending ? '另一页面已生成二维码' : '暂无已授权的手机';
    pair.textContent = pending ? '重新生成二维码' : data.paired ? '配对另一台手机' : '生成配对二维码';
    revoke.hidden = !data.paired && !pending;
  } catch {
    if (current !== request) return;
    qr.replaceChildren();
    status.textContent = '无法连接本机配对服务，请检查启动终端。';
  } finally {
    if (current === request) current = null;
  }
}
pair.onclick = () => update('pair');
revoke.onclick = () => update('revoke');
void update('status');
setInterval(() => { if (!current) void update('status'); }, 1500);
