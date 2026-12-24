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
        const waitMs = body.cmd === 'census_fill' ? 90000 : 35000;
        const timer = setTimeout(() => resolve({ ok: false, error: 'timeout: phone ne jawab nahi diya (session ON hai? accessibility ON hai?)' }), waitMs);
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
*{box-sizing:border-box}
body{font-family:sans-serif;margin:0;background:#111;color:#eee;overflow:hidden}
header{display:flex;align-items:center;gap:8px;padding:8px 12px;background:#1a1a1a;flex-wrap:wrap}
header b{font-size:17px;margin-right:4px}
button{padding:9px 14px;font-size:15px;border-radius:8px;border:0;background:#333;color:#fff;cursor:pointer}
button:active{background:#ff7a00}
#status{font-size:13px;color:#9e9}
#status.off{color:#e88}
#log{font-size:12px;color:#aaa;margin-left:auto;max-width:45%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
main{display:flex;justify-content:center;align-items:flex-start;height:calc(100vh - 96px);padding:6px}
#wrap{position:relative;height:100%;max-width:100%}
#shot{height:100%;max-width:100%;object-fit:contain;border:2px solid #444;border-radius:10px;background:#000;cursor:crosshair;touch-action:none;user-select:none;-webkit-user-drag:none}
#line{position:absolute;border-top:3px solid #ff7a00;transform-origin:0 50%;pointer-events:none;display:none;filter:drop-shadow(0 0 3px #000)}
#dot{position:absolute;width:18px;height:18px;border:3px solid #ff7a00;border-radius:50%;pointer-events:none;display:none;transform:translate(-50%,-50%)}
footer{padding:4px 12px;font-size:12px;color:#888;text-align:center}
#textview{display:none;flex:1;min-width:280px;max-width:560px;height:100%;overflow-y:auto;background:#181818;border:2px solid #ff7a00;border-radius:10px;padding:8px;margin-left:8px}
#textview h3{margin:4px 0 8px;font-size:15px;color:#ffb066}
#spatial{position:relative;width:100%;background:#000;border:2px solid #555;border-radius:10px;overflow:hidden;margin-bottom:8px}
.snode{position:absolute;background:rgba(255,122,0,.14);border:1px solid rgba(255,160,80,.75);color:#fff;font-size:10px;line-height:1.15;padding:1px 2px;overflow:hidden;text-align:left;border-radius:3px;cursor:pointer}
.snode:hover{background:rgba(255,122,0,.45)}
.snode.editable{border-color:#6cf;background:rgba(60,140,255,.18)}
.snode.checked{border-color:#7e7;background:rgba(60,200,60,.22)}
.snode.focused{outline:2px solid #ff7a00}
.snode.disabled{opacity:.45}
.win{font-size:12px;color:#9cf;margin:10px 0 4px;font-weight:bold}
.node{display:block;width:100%;text-align:left;background:#242424;margin:3px 0;padding:7px 9px;font-size:14px;line-height:1.35}
.node:hover{background:#333}
.node .meta{display:block;font-size:11px;color:#999}
.node .flag{color:#ffb066;font-size:11px}
main{gap:0}
</style></head><body>
<header>
<b>RK Phone</b>
<button id="btn-back">◀ Back</button>
<button id="btn-home">⌂ Home</button>
<button id="btn-recents">▦ Recents</button>
<button id="btn-refresh">⟳ Refresh</button>
<button id="btn-pause">⏸ Pause</button>
<button id="btn-text">📋 Text View</button>
<span id="status">check ho raha hai…</span>
<span id="log"></span>
</header>
<main><div id="wrap">
<img id="shot" alt="Phone screen — live aa rahi hai…" draggable="false">
<div id="line"></div><div id="dot"></div>
</div><aside id="textview"><h3>📋 Screen (live) — asli jagah par node, click = tap</h3><div id="spatial"></div><div id="nodes"></div></aside></main>
<footer>Click = tap · Drag = swipe · Scroll = scroll · Keyboard se seedha type hoga · Esc = Back</footer>
<script>
const TOKEN = ${JSON.stringify(token)};
const shot = document.getElementById('shot');
const wrap = document.getElementById('wrap');
const line = document.getElementById('line');
const dot = document.getElementById('dot');
const statusEl = document.getElementById('status');
const logEl = document.getElementById('log');
let paused = false;
let busy = false;          // ek command chal raha hai
let queue = Promise.resolve();
let dragging = false;
let typeBuffer = '';
let typeTimer = null;
let wheelAcc = 0, wheelAccX = 0, wheelTimer = null;
let lastShotAt = 0;

function log(msg) { logEl.textContent = msg; }

async function rawCmd(c, args) {
  const r = await fetch('/api/command', {method:'POST', headers:{'Content-Type':'application/json'},
    body: JSON.stringify({token: TOKEN, cmd: c, args: args || {}, wait: true})});
  const j = await r.json();
  return j.result || j;
}

// Saare commands ek line me chalte hain, takraav nahi hota.
function cmd(c, args) {
  const run = async () => {
    busy = true;
    try {
      const result = await rawCmd(c, args);
      if (result && result.ok === false) log(c + ': ' + (result.error || 'error'));
      return result;
    } catch (e) { log(c + ' error: ' + e.message); return {ok:false}; }
    finally { busy = false; }
  };
  queue = queue.then(run, run);
  return queue;
}

async function refreshShot() {
  if (paused || busy || dragging || document.hidden) return;
  const result = await cmd('screenshot', {width: 540, quality: 55});
  if (result && result.image_base64) {
    shot.src = 'data:' + (result.image_type || 'image/jpeg') + ';base64,' + result.image_base64;
    lastShotAt = Date.now();
    log('live · ' + new Date().toLocaleTimeString());
  }
}
// --- Screen-text view: screenshot black/protected ho to ye dikhta hai ---
const textView = document.getElementById('textview');
const nodesEl = document.getElementById('nodes');
let textMode = false;
let screenW = 1080, screenH = 2400;
function setTextMode(on) {
  textMode = on;
  textView.style.display = on ? 'block' : 'none';
  document.getElementById('btn-text').textContent = on ? '🖼 Screenshot' : '📋 Text View';
  if (on) refreshTree();
}
document.getElementById('btn-text').onclick = () => setTextMode(!textMode);
function esc(t) { const d = document.createElement('div'); d.textContent = t || ''; return d.innerHTML; }
async function refreshTree() {
  if (!textMode || paused || busy || dragging || document.hidden) return;
  const result = await cmd('screen');
  if (!result || !result.nodes) return;
  if (result.width) { screenW = result.width; screenH = result.height; }
  const wins = {};
  (result.window_info || []).forEach(w => { wins[w.index] = w; });
  let html = '';
  let lastWin = -1;
  result.nodes.forEach(n => {
    if (n.window !== lastWin) {
      lastWin = n.window;
      const w = wins[n.window] || {};
      html += '<div class="win">Window ' + n.window + ' · type ' + (w.type ?? '?') + ' · ' +
        esc(w.package || '') + (w.title ? ' · ' + esc(w.title) : '') + (w.focused ? ' · focused' : '') + '</div>';
    }
    const label = n.text || n.desc || n.hint || n.state || ('(' + (n.class || '').split('.').pop() + ')');
    const flags = [];
    if (n.checked) flags.push('✓checked');
    if (n.selected) flags.push('●selected');
    if (n.focused) flags.push('◎focused');
    if (n.scrollable) flags.push('↕scrollable');
    if (n.editable) flags.push('✎editable');
    if (n.enabled === false) flags.push('✗disabled');
    html += '<button class="node" data-bounds="' + n.bounds + '">' + esc(label) +
      (flags.length ? ' <span class="flag">' + flags.join(' ') + '</span>' : '') +
      "<span class='meta'>" + esc((n.class || '').split('.').pop()) + (n.view_id ? ' · ' + esc(n.view_id) : '') + (n.error ? ' · ⚠ ' + esc(n.error) : '') + ' · ' + n.bounds + '</span></button>';
  });
  nodesEl.innerHTML = html || '<div class="win">Koi node nahi mila</div>';
  const spatial = document.getElementById('spatial');
  spatial.style.aspectRatio = screenW + ' / ' + screenH;
  let shtml = '';
  result.nodes.filter(n => n.visible !== false).forEach(n => {
    const b = n.bounds.split(',').map(Number);
    if (b[2] <= b[0] || b[3] <= b[1]) return;
    const label = n.text || n.desc || n.hint || n.state || '';
    if (!label && !n.clickable && !n.editable) return;
    const cls = 'snode' + (n.editable ? ' editable' : '') + (n.checked ? ' checked' : '') +
      (n.focused ? ' focused' : '') + (n.enabled === false ? ' disabled' : '');
    shtml += '<button class="' + cls + '" data-bounds="' + n.bounds + '" title="' +
      esc(label + ' · ' + (n.view_id || '') + ' · ' + n.bounds) + '" style="left:' + (b[0]/screenW*100) +
      '%;top:' + (b[1]/screenH*100) + '%;width:' + ((b[2]-b[0])/screenW*100) +
      '%;height:' + ((b[3]-b[1])/screenH*100) + '%">' + esc(label) + '</button>';
  });
  spatial.innerHTML = shtml;
  log('text live · ' + result.nodes.length + ' nodes · ' + new Date().toLocaleTimeString());
}
document.getElementById('textview').addEventListener('click', (e) => {
  const btn = e.target.closest('.node,.snode');
  if (!btn) return;
  const b = btn.dataset.bounds.split(',').map(Number);
  const cx = (b[0] + b[2]) / 2 / screenW;
  const cy = (b[1] + b[3]) / 2 / screenH;
  cmd('tap', {x: cx, y: cy}).then(() => setTimeout(refreshTree, 500));
});
(function treeLoop() {
  refreshTree().finally(() => setTimeout(treeLoop, 2000));
})();
// Screenshot lagbhag poora black ho to khud text view khol do.
function checkBlack() {
  try {
    const c = document.createElement('canvas');
    c.width = 36; c.height = 64;
    const ctx = c.getContext('2d');
    ctx.drawImage(shot, 0, 0, 36, 64);
    const d = ctx.getImageData(0, 0, 36, 64).data;
    let dark = 0, total = 0;
    for (let i = 0; i < d.length; i += 16) {
      total++;
      if (d[i] < 18 && d[i+1] < 18 && d[i+2] < 18) dark++;
    }
    if (total && dark / total > 0.93 && !textMode) {
      setTextMode(true);
      log('screenshot black/protected — text view khul gaya');
    }
  } catch (e) { /* ignore */ }
}
shot.addEventListener('load', checkBlack);

// Live loop: har ~1.5s, command/drag ke time ruk jata hai.
(function loop() {
  refreshShot().finally(() => setTimeout(loop, 1500));
})();

async function status() {
  try {
    const r = await fetch('/api/status?token=' + TOKEN);
    const j = await r.json();
    statusEl.textContent = j.phone_online ? '● ONLINE' : '● OFFLINE — session ON karo';
    statusEl.className = j.phone_online ? '' : 'off';
  } catch (e) { statusEl.textContent = '● status error'; statusEl.className = 'off'; }
}
status(); setInterval(status, 5000);

function afterAction() { setTimeout(refreshShot, 400); }

document.getElementById('btn-back').onclick = () => cmd('back').then(afterAction);
document.getElementById('btn-home').onclick = () => cmd('home').then(afterAction);
document.getElementById('btn-recents').onclick = () => cmd('recents').then(afterAction);
document.getElementById('btn-refresh').onclick = () => { paused = false; syncPause(); refreshShot(); };
const pauseBtn = document.getElementById('btn-pause');
function syncPause() { pauseBtn.textContent = paused ? '▶ Resume' : '⏸ Pause'; }
pauseBtn.onclick = () => { paused = !paused; syncPause(); log(paused ? 'live paused' : 'live chalu'); };

// --- Screen par click / drag / long-press ---
let downAt = 0, downX = 0, downY = 0;
function ratio(e) {
  const r = shot.getBoundingClientRect();
  return {
    x: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)),
    y: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)),
    px: e.clientX - r.left, py: e.clientY - r.top, rect: r
  };
}
shot.addEventListener('pointerdown', (e) => {
  e.preventDefault();
  shot.setPointerCapture(e.pointerId);
  const p = ratio(e);
  dragging = true; downAt = Date.now(); downX = p.x; downY = p.y;
  dot.style.display = 'block';
  dot.style.left = (shot.offsetLeft + p.px) + 'px';
  dot.style.top = (shot.offsetTop + p.py) + 'px';
});
shot.addEventListener('pointermove', (e) => {
  if (!dragging) return;
  const p = ratio(e);
  const r = p.rect;
  const x1 = shot.offsetLeft + downX * r.width, y1 = shot.offsetTop + downY * r.height;
  const x2 = shot.offsetLeft + p.px, y2 = shot.offsetTop + p.py;
  const dx = x2 - x1, dy = y2 - y1;
  line.style.display = 'block';
  line.style.left = x1 + 'px'; line.style.top = y1 + 'px';
  line.style.width = Math.hypot(dx, dy) + 'px';
  line.style.transform = 'rotate(' + Math.atan2(dy, dx) + 'rad)';
});
shot.addEventListener('pointerup', (e) => {
  if (!dragging) return;
  dragging = false;
  line.style.display = 'none'; dot.style.display = 'none';
  const p = ratio(e);
  const dist = Math.hypot(p.x - downX, p.y - downY);
  const held = Date.now() - downAt;
  if (dist < 0.02) {
    if (held > 500) cmd('swipe', {x1: downX, y1: downY, x2: downX, y2: downY, duration: 650}).then(afterAction); // long-press
    else cmd('tap', {x: p.x, y: p.y}).then(afterAction);
  } else {
    const dur = Math.min(600, Math.max(150, held));
    cmd('swipe', {x1: downX, y1: downY, x2: p.x, y2: p.y, duration: dur}).then(afterAction);
  }
});
shot.addEventListener('pointercancel', () => { dragging = false; line.style.display = 'none'; dot.style.display = 'none'; });
shot.addEventListener('contextmenu', (e) => e.preventDefault());

// --- Scroll wheel = swipe ---
shot.addEventListener('wheel', (e) => {
  e.preventDefault();
  wheelAcc += e.deltaY; wheelAccX += e.deltaX;
  clearTimeout(wheelTimer);
  wheelTimer = setTimeout(() => {
    const dy = wheelAcc, dx = wheelAccX;
    wheelAcc = 0; wheelAccX = 0;
    if (Math.abs(dy) >= Math.abs(dx) && Math.abs(dy) > 5) {
      const mag = Math.min(0.45, Math.max(0.15, Math.abs(dy) / 900));
      // wheel neeche = page neeche = ungli upar swipe
      const y1 = dy > 0 ? 0.5 + mag / 2 : 0.5 - mag / 2;
      const y2 = dy > 0 ? 0.5 - mag / 2 : 0.5 + mag / 2;
      cmd('swipe', {x1: 0.5, y1: y1, x2: 0.5, y2: y2, duration: 250}).then(afterAction);
    } else if (Math.abs(dx) > 5) {
      const mag = Math.min(0.45, Math.max(0.15, Math.abs(dx) / 900));
      const x1 = dx > 0 ? 0.5 + mag / 2 : 0.5 - mag / 2;
      const x2 = dx > 0 ? 0.5 - mag / 2 : 0.5 + mag / 2;
      cmd('swipe', {x1: x1, y1: 0.5, x2: x2, y2: 0.5, duration: 250}).then(afterAction);
    }
  }, 120);
}, {passive: false});

// --- Keyboard seedha phone me ---
function flushType() {
  if (!typeBuffer) return Promise.resolve();
  const text = typeBuffer; typeBuffer = '';
  return cmd('type', {text: text, append: true}).then(afterAction);
}
window.addEventListener('keydown', (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === 'Escape') { e.preventDefault(); flushType().then(() => cmd('back').then(afterAction)); return; }
  if (e.key === 'Backspace') {
    e.preventDefault();
    if (typeBuffer) { typeBuffer = typeBuffer.slice(0, -1); log('type: ' + typeBuffer); }
    else cmd('key', {key: 'backspace'}).then(afterAction);
    return;
  }
  if (e.key === 'Enter') {
    e.preventDefault();
    flushType().then(() => cmd('key', {key: 'enter'}).then(afterAction));
    return;
  }
  if (e.key && e.key.length === 1) {
    e.preventDefault();
    typeBuffer += e.key;
    log('type: ' + typeBuffer);
    clearTimeout(typeTimer);
    typeTimer = setTimeout(flushType, 300);
  }
});
window.addEventListener('paste', (e) => {
  const text = (e.clipboardData || window.clipboardData).getData('text');
  if (text) { e.preventDefault(); typeBuffer += text; flushType(); }
});
</script></body></html>`;
}


http.createServer((req, res) => {
  handle(req, res).catch((e) => sendJson(res, 500, { ok: false, error: String(e && e.message || e) }));
}).listen(PORT, () => console.log('RK relay listening on ' + PORT));
