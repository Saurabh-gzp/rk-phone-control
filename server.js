// RK Phone Control relay — bina kisi dependency ke Node server.
// Phone command poll karta hai, browser page /c/<token> se control hota hai.
// Token hi password hai: bina sahi token koi command nahi chalegi.
'use strict';
const http = require('http');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const TOKEN_RE = /^[a-f0-9]{32}$/;
const CMD_TTL_MS = 60 * 1000;

// token -> { queue: [], pollWaiters: [], lastPoll: 0 }
const phones = new Map();
// id -> { token, result, waiters: [], created }
const pending = new Map();

function phone(token) {
  if (!phones.has(token)) phones.set(token, { queue: [], pollWaiters: [], lastPoll: 0 });
  return phones.get(token);
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 5 * 1024 * 1024) req.destroy(); });
    req.on('end', () => {
      try { resolve(JSON.parse(data || '{}')); } catch { resolve({}); }
    });
  });
}

setInterval(() => {
  const now = Date.now();
  for (const [id, p] of pending) {
    if (now - p.created > CMD_TTL_MS) {
      p.waiters.forEach((w) => w({ ok: false, error: 'timeout: phone ne jawab nahi diya (session ON hai?)' }));
      pending.delete(id);
    }
  }
  for (const ph of phones.values()) {
    ph.queue = ph.queue.filter((c) => now - c.created < CMD_TTL_MS);
  }
}, 10000);

async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const path = url.pathname;

  if (path === '/' || path === '/health') {
    return sendJson(res, 200, { ok: true, service: 'rk-phone-control-relay' });
  }

  // Browser controller page: /c/<token>
  const pageMatch = path.match(/^\/c\/([a-f0-9]{32})$/);
  if (pageMatch && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(controllerPage(pageMatch[1]));
  }

  // Phone: command ke liye long-poll
  if (path === '/api/poll' && req.method === 'GET') {
    const token = url.searchParams.get('token') || '';
    if (!TOKEN_RE.test(token)) return sendJson(res, 401, { ok: false, error: 'bad_token' });
    const ph = phone(token);
    ph.lastPoll = Date.now();
    if (ph.queue.length) return sendJson(res, 200, ph.queue.shift());
    // 20 second tak ruko, command aate hi bhej do
    return new Promise((resolve) => {
      const waiter = (cmd) => { clearTimeout(timer); sendJson(res, 200, cmd || {}); resolve(); };
      const timer = setTimeout(() => {
        ph.pollWaiters = ph.pollWaiters.filter((w) => w !== waiter);
        sendJson(res, 200, {});
        resolve();
      }, 20000);
      ph.pollWaiters.push(waiter);
      req.on('close', () => {
        clearTimeout(timer);
        ph.pollWaiters = ph.pollWaiters.filter((w) => w !== waiter);
      });
    });
  }

  // Phone: result bhejna
  if (path === '/api/result' && req.method === 'POST') {
    const body = await readBody(req);
    if (!TOKEN_RE.test(body.token || '')) return sendJson(res, 401, { ok: false, error: 'bad_token' });
    const p = pending.get(body.id);
    if (p && p.token === body.token) {
      p.result = body.result || { ok: false, error: 'empty_result' };
      p.waiters.forEach((w) => w(p.result));
      p.waiters = [];
      setTimeout(() => pending.delete(body.id), 30000);
    }
    return sendJson(res, 200, { ok: true });
  }

  // Browser/CLI: command bhejna. wait=true ho to result aane tak ruko.
  if (path === '/api/command' && req.method === 'POST') {
    const body = await readBody(req);
    const token = body.token || '';
    if (!TOKEN_RE.test(token)) return sendJson(res, 401, { ok: false, error: 'bad_token' });
    if (!body.cmd) return sendJson(res, 400, { ok: false, error: 'cmd_missing' });
    const id = crypto.randomBytes(8).toString('hex');
    const command = { id, cmd: String(body.cmd), args: body.args || {}, created: Date.now() };
    const entry = { token, result: null, waiters: [], created: Date.now() };
    pending.set(id, entry);
    const ph = phone(token);
    if (ph.pollWaiters.length) {
      ph.pollWaiters.shift()(command);
    } else {
      ph.queue.push(command);
    }
    if (body.wait) {
      const result = await new Promise((resolve) => {
        const timer = setTimeout(() => resolve({ ok: false, error: 'timeout: phone ne jawab nahi diya (session ON hai? accessibility ON hai?)' }), 35000);
        entry.waiters.push((r) => { clearTimeout(timer); resolve(r); });
      });
      return sendJson(res, 200, { id, result });
    }
    return sendJson(res, 200, { ok: true, id });
  }

  // Result baad me lena (wait=false wale command ke liye)
  if (path === '/api/result' && req.method === 'GET') {
    const token = url.searchParams.get('token') || '';
    const id = url.searchParams.get('id') || '';
    if (!TOKEN_RE.test(token)) return sendJson(res, 401, { ok: false, error: 'bad_token' });
    const p = pending.get(id);
    if (!p || p.token !== token) return sendJson(res, 404, { ok: false, error: 'not_found' });
    if (!p.result) return sendJson(res, 200, { ok: true, pending: true });
    return sendJson(res, 200, { id, result: p.result });
  }

  if (path === '/api/status' && req.method === 'GET') {
    const token = url.searchParams.get('token') || '';
    if (!TOKEN_RE.test(token)) return sendJson(res, 401, { ok: false, error: 'bad_token' });
    const ph = phones.get(token);
    const last = ph ? ph.lastPoll : 0;
    return sendJson(res, 200, {
      ok: true,
      phone_online: Date.now() - last < 30000,
      last_poll_seconds_ago: last ? Math.round((Date.now() - last) / 1000) : null,
    });
  }

  return sendJson(res, 404, { ok: false, error: 'not_found' });
}

function controllerPage(token) {
  return `<!doctype html>
<html lang="hi"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>RK Phone Control</title>
<style>
body{font-family:sans-serif;margin:16px;background:#111;color:#eee}
button{padding:12px 16px;margin:4px;font-size:16px;border-radius:8px;border:0;background:#ff7a00;color:#fff;cursor:pointer}
button.alt{background:#333}
input{padding:11px;margin:4px;font-size:16px;border-radius:8px;border:1px solid #555;background:#222;color:#fff}
#shot{max-width:420px;width:100%;border:2px solid #444;border-radius:8px;cursor:crosshair;background:#000;min-height:200px}
#out{white-space:pre-wrap;background:#1c1c1c;padding:12px;border-radius:8px;max-height:320px;overflow:auto}
.row{display:flex;flex-wrap:wrap;align-items:center}
</style></head><body>
<h2>RK Phone Control</h2>
<p id="status">Status check ho raha hai...</p>
<div class="row">
<button id="btn-screenshot">Screenshot</button>
<button id="btn-tree">Screen Text</button>
<button id="btn-ping" class="alt">Ping</button>
<button id="btn-back" class="alt">Back</button>
<button id="btn-home" class="alt">Home</button>
<button id="btn-recents" class="alt">Recents</button>
</div>
<div class="row">
<button id="btn-swipe-up" class="alt">Swipe Up</button>
<button id="btn-swipe-down" class="alt">Swipe Down</button>
<button id="btn-swipe-left" class="alt">Swipe Left</button>
<button id="btn-swipe-right" class="alt">Swipe Right</button>
</div>
<p>Screenshot par click karne se phone par wahi jagah tap hoga.</p>
<img id="shot" alt="Phone screenshot yahan dikhega">
<div class="row">
<input id="type-text" placeholder="Type karne wala text" size="28">
<button id="btn-type">Type Karo</button>
</div>
<div class="row">
<input id="click-text" placeholder="Button ka text, jaise Save" size="28">
<button id="btn-click-text">Text Par Tap</button>
</div>
<div class="row">
<input id="open-package" placeholder="App package, jaise com.whatsapp" size="28">
<button id="btn-open">App Kholo</button>
<button id="btn-apps" class="alt">Apps List</button>
</div>
<h3>Result</h3>
<div id="out">Taiyaar hai.</div>
<script>
const TOKEN = ${JSON.stringify(token)};
const out = document.getElementById('out');
const shot = document.getElementById('shot');
async function cmd(c, args) {
  out.textContent = 'Bhej raha hai: ' + c + ' ...';
  try {
    const r = await fetch('/api/command', {method:'POST', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({token: TOKEN, cmd: c, args: args || {}, wait: true})});
    const j = await r.json();
    const result = j.result || j;
    if (result.image_base64) {
      shot.src = 'data:' + (result.image_type || 'image/jpeg') + ';base64,' + result.image_base64;
      const copy = Object.assign({}, result); delete copy.image_base64;
      out.textContent = JSON.stringify(copy, null, 2);
    } else if (result.text) {
      out.textContent = result.text;
    } else {
      out.textContent = JSON.stringify(result, null, 2);
    }
    return result;
  } catch (e) { out.textContent = 'Error: ' + e.message; }
}
async function status() {
  try {
    const r = await fetch('/api/status?token=' + TOKEN);
    const j = await r.json();
    document.getElementById('status').textContent = j.phone_online
      ? 'Phone ONLINE hai' : 'Phone offline lag raha hai — app me session ON karo';
  } catch (e) { document.getElementById('status').textContent = 'Status error: ' + e.message; }
}
document.getElementById('btn-screenshot').onclick = () => cmd('screenshot');
document.getElementById('btn-tree').onclick = () => cmd('tree');
document.getElementById('btn-ping').onclick = () => cmd('ping');
document.getElementById('btn-back').onclick = () => cmd('back');
document.getElementById('btn-home').onclick = () => cmd('home');
document.getElementById('btn-recents').onclick = () => cmd('recents');
document.getElementById('btn-swipe-up').onclick = () => cmd('swipe', {x1:0.5,y1:0.75,x2:0.5,y2:0.3});
document.getElementById('btn-swipe-down').onclick = () => cmd('swipe', {x1:0.5,y1:0.3,x2:0.5,y2:0.75});
document.getElementById('btn-swipe-left').onclick = () => cmd('swipe', {x1:0.8,y1:0.5,x2:0.2,y2:0.5});
document.getElementById('btn-swipe-right').onclick = () => cmd('swipe', {x1:0.2,y1:0.5,x2:0.8,y2:0.5});
document.getElementById('btn-type').onclick = () => cmd('type', {text: document.getElementById('type-text').value});
document.getElementById('btn-click-text').onclick = () => cmd('click_text', {text: document.getElementById('click-text').value});
document.getElementById('btn-open').onclick = () => cmd('open', {package: document.getElementById('open-package').value.trim()});
document.getElementById('btn-apps').onclick = () => cmd('apps');
shot.onclick = (e) => {
  const r = shot.getBoundingClientRect();
  const x = (e.clientX - r.left) / r.width;
  const y = (e.clientY - r.top) / r.height;
  cmd('tap', {x: x, y: y}).then(() => setTimeout(() => cmd('screenshot'), 700));
};
status(); setInterval(status, 10000);
cmd('screenshot');
</script></body></html>`;
}

http.createServer((req, res) => {
  handle(req, res).catch((e) => sendJson(res, 500, { ok: false, error: String(e && e.message || e) }));
}).listen(PORT, () => console.log('RK relay listening on ' + PORT));
