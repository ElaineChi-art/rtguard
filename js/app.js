// 居安守護器：手機/電腦控制面板＋開發者模式
import { Device, fmtThreads } from './firmware.js';
import { Cloud } from './cloud.js';
import { MQTT, RF_CODES } from './periph.js';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

// ───────── 圖示（自繪 SVG）─────────
const I = {
  home: '<path d="M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/>',
  history: '<path d="M4 19V9M10 19V5M16 19v-7M22 19H2"/>',
  world: '<path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0"/><circle cx="16" cy="6" r="2"/><circle cx="10" cy="12" r="2"/><circle cx="18" cy="18" r="2"/>',
  dev: '<rect x="5" y="5" width="14" height="14" rx="2"/><path d="M9 1v4M15 1v4M9 19v4M15 19v4M1 9h4M1 15h4M19 9h4M19 15h4"/><rect x="9" y="9" width="6" height="6"/>',
  shield: '<path d="M12 2 4 5v6c0 5 3.4 9.4 8 11 4.6-1.6 8-6 8-11V5z"/><path d="m8.5 12 2.5 2.5 4.5-5"/>',
  alarm: '<path d="M12 2 4 5v6c0 5 3.4 9.4 8 11 4.6-1.6 8-6 8-11V5z"/><path d="M12 7v6M12 16.5v.5"/>',
  door: '<path d="M5 21V4a1 1 0 0 1 1-1h9v18M3 21h18M15 3l4 2v16"/><circle cx="12" cy="12" r=".8"/>',
  smoke: '<path d="M12 22c4 0 7-2.7 7-6.5 0-3-2-5.2-3.5-6.8.2 1.8-.6 3.3-2 3.8C14 9 12.5 5.5 9 2c.5 3.5-4 6.6-4 12 0 4.2 3 8 7 8z"/>',
  motion: '<circle cx="13" cy="4" r="2"/><path d="m9 22 3-8 3 3v5M7 13l2-5 4-1 3 4 3 1M12 14l-2-3"/>',
  remote: '<rect x="7" y="2" width="10" height="20" rx="3"/><circle cx="12" cy="7" r="1.5"/><path d="M10 12h4M10 15h4"/>',
  vent: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M6 8h12M6 12h12M6 16h12"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.5v.5"/>',
  bell: '<path d="M6 16V11a6 6 0 1 1 12 0v5l2 2H4zM10 21h4"/>',
  wifi: '<path d="M2 9a15 15 0 0 1 20 0M5 12.5a10 10 0 0 1 14 0M8.5 16a5 5 0 0 1 7 0"/><circle cx="12" cy="19.5" r="1"/>',
  temp: '<path d="M14 14.8V4a2 2 0 1 0-4 0v10.8a4 4 0 1 0 4 0z"/>',
  power: '<path d="M12 2v10M6.3 5.6a8 8 0 1 0 11.4 0"/>',
  cmd: '<path d="m5 7 5 5-5 5M12 19h7"/>',
};
const svg = (n, extra = '') => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" ${extra}>${I[n]}</svg>`;

const TABS = { home: ['首頁', 'home'], history: ['紀錄', 'history'], world: ['模擬環境', 'world'], dev: ['開發者', 'dev'] };
const SENSORS = {
  gate: { name: '大門', icon: 'door', hot: '門被打開了', idle: '關著', verb: '大門被打開' },
  smoke: { name: '煙霧', icon: 'smoke', hot: '偵測到煙霧', idle: '正常', verb: '偵測到煙霧' },
  infrared: { name: '人體感應', icon: 'motion', hot: '有人在移動', idle: '無人', verb: '有人在移動' },
};

// ───────── 狀態 ─────────
const UIKEY = 'rtguard.ui.v1';
const ui = Object.assign({ ventSteps: 0, alarm: null, climate: [26, 58], bug: false }, JSON.parse(localStorage.getItem(UIKEY) || '{}'));
const saveUI = () => localStorage.setItem(UIKEY, JSON.stringify(ui));
const cloud = new Cloud({ storageKey: 'rtguard.cloud.v1' });
const dev = new Device({ cloud, climate: ui.climate, fixNul: !ui.bug });
let bootWall = Date.now();
let tab = 'home';

// ───────── 小工具 ─────────
function ago(t) {
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (s < 5) return '剛剛';
  if (s < 60) return `${s} 秒前`;
  if (s < 3600) return `${Math.floor(s / 60)} 分鐘前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小時前`;
  return new Date(t).toLocaleDateString('zh-TW');
}
const hm = t => new Date(t).toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
function toast(msg) { const t = $('#toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.remove('show'), 2200); }
function fitCanvas(c) {
  const dpr = window.devicePixelRatio || 1, w = c.clientWidth, h = c.clientHeight || +c.getAttribute('height');
  if (!w) return null;
  if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); }
  const g = c.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, w, h);
  return { g, w, h };
}
const dark = () => matchMedia('(prefers-color-scheme: dark)').matches;

// ───────── 導覽 ─────────
function buildNav() {
  $$('[data-tab]').forEach(b => { const [label, ic] = TABS[b.dataset.tab]; b.innerHTML = svg(ic) + `<span>${label}</span>`; b.addEventListener('click', () => go(b.dataset.tab)); });
  $('#logo1').innerHTML = svg('shield', 'width="22" height="22"');
  $$('.icon-btn[data-about]').forEach(b => b.innerHTML = svg('info'));
  $$('[data-about]').forEach(a => a.addEventListener('click', e => { e.preventDefault(); $('#about').showModal(); }));
  $('#about-close').addEventListener('click', () => $('#about').close());
  $$('[data-goto]').forEach(a => a.addEventListener('click', e => { e.preventDefault(); go(a.dataset.goto); }));
  window.addEventListener('hashchange', () => go(location.hash.slice(1) || 'home', true));
}
function go(t, fromHash) {
  if (!TABS[t]) t = 'home';
  tab = t;
  $$('.page').forEach(p => p.classList.toggle('hidden', p.dataset.page !== t));
  $$('[data-tab]').forEach(b => { if (b.dataset.tab === t) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current'); });
  if (!fromHash) history.replaceState(null, '', '#' + t);
  window.scrollTo(0, 0);
  renderAll();
}

// ───────── 首頁 ─────────
function deviceState() {
  if (cloud.online && dev.mq.connected) return 'online';
  if (Date.now() - bootWall < 15000 && dev.opts.cable) return 'connecting';
  return 'offline';
}
function renderHeader() {
  const st = deviceState();
  const net = $('#h-net');
  const map = { online: ['ok', '在線'], connecting: ['warn', '連線中'], offline: ['bad', '離線'] };
  net.innerHTML = `<span class="dot ${map[st][0]}"></span><span>${map[st][1]}</span>`;
  const sub = { online: '已連上雲端', connecting: '開機中，正在連上雲端…', offline: dev.opts.cable ? '連不上雲端' : '網路線已拔除' }[st];
  $('#h-sub').textContent = sub;
}
function renderHero() {
  const el = $('#h-hero'), st = deviceState();
  el.className = 'card hero c12';
  if (ui.alarm) {
    const s = SENSORS[ui.alarm.key];
    el.classList.add('alarm');
    el.innerHTML = `<div class="shield">${svg('alarm')}</div><div><h3>警報：${s.verb}</h3><p>${ago(ui.alarm.t)} · 蜂鳴器正在響</p></div>
      <div class="act"><button class="btn white" id="h-silence">解除警報</button></div>`;
    $('#h-silence').onclick = () => silence();
  } else if (st === 'connecting') {
    el.classList.add('connecting');
    el.innerHTML = `<div class="shield">${svg('wifi')}</div><div><h3>正在連線…</h3><p>裝置剛開機，約 7 秒後連上雲端（第一次連線會失敗、5 秒後自動重試，跟真的韌體一樣）</p></div>`;
  } else if (st === 'offline') {
    el.classList.add('offline');
    el.innerHTML = `<div class="shield">${svg('wifi')}</div><div><h3>裝置離線</h3><p>${dev.opts.cable ? '雲端超過 45 秒沒收到裝置的消息。' : '網路線被拔掉了，裝置每 5 秒重試一次。'}</p></div>
      <div class="act">${dev.opts.cable ? '' : '<button class="btn primary" id="h-plug">接回網路線</button>'}</div>`;
    const p = $('#h-plug'); if (p) p.onclick = () => setCable(true);
  } else {
    const last = [...cloud.feed].reverse().find(f => f.kind === 'alarm');
    el.innerHTML = `<div class="shield">${svg('shield')}</div><div><h3>守護中 · 一切正常</h3><p>${last ? '上一次警報：' + last.text + '，' + ago(last.t) : '目前沒有任何警報'}</p></div>
      <div class="act"><button class="btn" id="h-test">${svg('bell', 'width="16" height="16" style="vertical-align:-3px"')} 測試蜂鳴器</button></div>`;
    $('#h-test').onclick = () => { const r = cloud.sendCmd('beepopen'); toast(r.status === '已送出' ? '已送出 beepopen：蜂鳴器會響，記得按「解除警報」' : r.status); if (r.status === '已送出') { ui.alarm = { key: 'gate', t: Date.now(), test: true }; saveUI(); renderHero(); } };
  }
  if (ui.alarm && ui.alarm.test) { const h = el.querySelector('h3'); if (h) h.textContent = '測試中：蜂鳴器正在響'; }
}
function silence() {
  const r = cloud.sendCmd('beepclose');
  if (r.status === '已送出') { ui.alarm = null; saveUI(); cloud.addFeed('ok', '已解除警報（送出 beepclose）'); toast('已送出 beepclose，蜂鳴器關閉'); }
  else toast('裝置離線，命令沒送出');
  renderHero(); renderSensors();
}
function comfort(t, h) {
  if (t >= 40) return ['bad', '過熱'];
  if (t >= 29) return ['warm', h >= 65 ? '悶熱' : '炎熱'];
  if (t < 16) return ['cold', '寒冷'];
  if (t < 19) return ['cold', '偏涼'];
  if (h >= 75) return ['warm', '潮濕'];
  if (h < 35) return ['warm', '乾燥'];
  return ['', '舒適'];
}
function renderClimate() {
  const el = $('#h-climate');
  const T = cloud.last('temperature'), H = cloud.last('humidity');
  let body;
  if (!T || !H) body = `<div class="empty">等待第一筆溫濕度資料…（裝置連上雲端後約 2.5 秒）</div>`;
  else {
    const [cls, label] = comfort(T[1], H[1]);
    const stale = Date.now() - T[0] > 15000;
    body = `<div class="climate"><div><div class="metric-label">${svg('temp', 'width="14" height="14" style="vertical-align:-2px"')} 溫度</div><div class="big">${T[1]}<small>°C</small></div></div>
      <div><div class="metric-label">濕度</div><div class="big">${H[1]}<small>%</small></div></div>
      <div style="margin-left:auto;text-align:right"><span class="comfort ${cls}">${label}</span></div></div>
      <canvas class="spark" id="h-spark" role="img" aria-label="最近 30 分鐘溫濕度"></canvas>
      <div class="foot-note">${stale ? '<b style="color:var(--bad)">超過 15 秒沒有新的溫濕度資料</b>：上傳任務可能因斷線而結束了（書上的寫法就是這樣），請到「模擬環境」重新開機裝置。' : `每 5.5 秒更新 · 上次 ${ago(T[0])} · 最近 30 分鐘`}</div>`;
  }
  el.innerHTML = `<h2>室內環境<span class="right">DHT11</span></h2>` + body;
  const c = $('#h-spark'); if (c) drawSeries(c, 1800000, true);
}
function renderSensors() {
  const el = $('#h-sensors');
  const day0 = new Date(); day0.setHours(0, 0, 0, 0);
  el.innerHTML = Object.entries(SENSORS).map(([k, s]) => {
    const pts = cloud.streams[k] || [];
    const last = pts[pts.length - 1];
    const today = pts.filter(p => p[0] >= +day0).length;
    const hot = last && Date.now() - last[0] < 60000;
    return `<div class="sensor ${hot ? 'hot' : ''}"><div class="ic">${svg(s.icon)}</div><b>${s.name}</b>
      <div class="st">${hot ? s.hot : (last ? `${s.idle} · 上次 ${ago(last[0])}` : s.idle)}</div><div class="st">今天 ${today} 次</div></div>`;
  }).join('');
}
// 通風窗：每個 forward/backward 命令 = 4 步 = 0.703°（28BYJ-48 減速後）
const DEG_PER_CMD = 4 * 360 / 2048;
let ventJob = null;
function renderVent() {
  const el = $('#h-vent');
  const deg = ui.ventSteps * 360 / 2048;
  const a = Math.max(0, Math.min(90, deg));
  const busy = !!ventJob;
  const slats = [0, 1, 2, 3, 4].map(i => {
    const cy0 = 28 + i * 22, hh = Math.max(2, 22 * Math.cos(a * Math.PI / 180));
    return `<rect x="22" y="${(cy0 - hh / 2 + 11).toFixed(1)}" width="96" height="${hh.toFixed(1)}" rx="2" fill="url(#slat)" stroke="rgba(0,0,0,.12)" stroke-width=".6"/>`;
  }).join('');
  el.innerHTML = `<h2>通風窗<span class="right">步進馬達</span></h2>
    <div class="vent"><svg class="dial" viewBox="0 0 140 160" role="img" aria-label="通風窗角度約 ${a.toFixed(0)} 度">
      <defs><linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#8ec5ff"/><stop offset="1" stop-color="#d9ecff"/></linearGradient>
      <linearGradient id="slat" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#f4f4f2"/><stop offset="1" stop-color="#d7d6d2"/></linearGradient></defs>
      <rect x="14" y="20" width="112" height="124" rx="10" fill="var(--card2)" stroke="var(--line)" stroke-width="2"/>
      <rect x="22" y="28" width="96" height="110" rx="4" fill="url(#sky)" opacity="${(0.25 + a / 90 * 0.75).toFixed(2)}"/>
      ${slats}
      <text x="70" y="13" text-anchor="middle" font-size="13" font-weight="700" fill="var(--ink)">${a.toFixed(0)}°</text></svg>
      <div class="ctrl"><div class="muted" style="font-size:13px">${busy ? `轉動中… 已送出 ${ventJob.done}/${ventJob.n} 個命令` : (a < 1 ? '關閉' : a > 89 ? '全開' : '開啟約 ' + a.toFixed(0) + '°')}</div>
        <div class="progress"><i style="width:${busy ? (ventJob.done / ventJob.n * 100) : (a / 90 * 100)}%"></i></div>
        <div class="row"><button class="btn sm" data-v="0" ${busy ? 'disabled' : ''}>關閉</button><button class="btn sm" data-v="45" ${busy ? 'disabled' : ''}>半開</button><button class="btn sm" data-v="90" ${busy ? 'disabled' : ''}>全開</button></div>
        <div class="row"><button class="btn sm" data-d="-5" ${busy ? 'disabled' : ''}>－5°</button><button class="btn sm" data-d="5" ${busy ? 'disabled' : ''}>＋5°</button>${busy ? '<button class="btn sm danger" id="v-stop">停止</button>' : ''}</div>
        <div class="foot-note" style="margin-top:2px">角度是 App 依送出的命令推算的（每個命令轉 0.7°）；馬達沒有位置回報，實際角度可能有誤差。</div></div></div>`;
  $$('[data-v]', el).forEach(b => b.onclick = () => ventTo(+b.dataset.v));
  $$('[data-d]', el).forEach(b => b.onclick = () => ventTo(Math.max(0, Math.min(90, deg + +b.dataset.d))));
  const s = $('#v-stop'); if (s) s.onclick = () => { ventJob.stop = true; };
}
function ventTo(target) {
  if (ventJob) return;
  if (deviceState() !== 'online') { toast('裝置離線，無法控制'); return; }
  const cur = ui.ventSteps * 360 / 2048;
  const n = Math.round(Math.abs(target - cur) / DEG_PER_CMD);
  if (!n) return;
  const cmd = target > cur ? 'forward' : 'backward';
  ventJob = { n, done: 0, cmd };
  cloud.addFeed('info', `通風窗${cmd === 'forward' ? '打開' : '關上'}到約 ${Math.round(target)}°（送出 ${n} 個 ${cmd}）`);
  const tick = () => {
    if (!ventJob) return;
    if (ventJob.stop || ventJob.done >= ventJob.n || deviceState() !== 'online') { ventJob = null; renderVent(); return; }
    const r = cloud.sendCmd(cmd, 'vent');
    if (r.status === '已送出') { ui.ventSteps += cmd === 'forward' ? 4 : -4; ventJob.done++; saveUI(); }
    renderVent();
    setTimeout(tick, 90);
  };
  tick();
}
function feedItem(f) {
  const ic = f.kind === 'alarm' ? ['bad', 'alarm'] : f.kind === 'ok' ? ['ok', 'shield'] : f.kind === 'online' ? ['ok', 'wifi'] : f.kind === 'offline' ? ['bad', 'wifi'] : ['info', f.kind === 'cmd' ? 'cmd' : 'info'];
  return `<li><div class="fi ${ic[0]}">${svg(ic[1])}</div><div class="ft"><div>${esc(f.text)}</div><small>${hm(f.t)} · ${ago(f.t)}</small></div></li>`;
}
function renderFeed() {
  const items = cloud.feed.slice(-6).reverse();
  $('#h-feed').innerHTML = items.length ? items.map(feedItem).join('') : '<li class="empty">還沒有事件。到「模擬環境」開個門試試。</li>';
}

// ───────── 紀錄 ─────────
let range = 1800000;
function drawSeries(c, win, compact) {
  const f = fitCanvas(c); if (!f) return;
  const { g, w, h } = f;
  const now = Date.now();
  const T = (cloud.streams.temperature || []).filter(p => !win || p[0] >= now - win);
  const H = (cloud.streams.humidity || []).filter(p => !win || p[0] >= now - win);
  const all = T.concat(H);
  const ink3 = dark() ? '#7c7c84' : '#8e8e93', line = dark() ? 'rgba(255,255,255,.08)' : 'rgba(0,0,0,.07)';
  const padL = compact ? 4 : 36, padR = compact ? 4 : 36, padT = 8, padB = compact ? 4 : 22;
  if (all.length < 1) { g.fillStyle = ink3; g.font = '13px sans-serif'; g.fillText('還沒有資料', padL + 8, h / 2); return; }
  const first = Math.min(...all.map(p => p[0]));
  const t0 = Math.max(win ? now - win : first, Math.min(first - 5000, now - 120000)), t1 = now;   // 資料不夠長時，視窗縮到資料範圍（至少 2 分鐘）
  const X = t => padL + (t - t0) / Math.max(1, t1 - t0) * (w - padL - padR);
  const tv = T.map(p => p[1]), hv = H.map(p => p[1]);
  const tmin = Math.min(...tv, 50) , tmax = Math.max(...tv, 0);
  const tlo = Math.max(0, Math.floor((tv.length ? Math.min(...tv) : 20) - 3)), thi = Math.min(50, Math.ceil((tv.length ? Math.max(...tv) : 30) + 3));
  const hlo = Math.max(20, Math.floor((hv.length ? Math.min(...hv) : 40) - 5)), hhi = Math.min(90, Math.ceil((hv.length ? Math.max(...hv) : 70) + 5));
  void tmin; void tmax;
  const YT = v => padT + (1 - (v - tlo) / Math.max(1, thi - tlo)) * (h - padT - padB);
  const YH = v => padT + (1 - (v - hlo) / Math.max(1, hhi - hlo)) * (h - padT - padB);
  g.strokeStyle = line; g.lineWidth = 1;
  for (let i = 0; i <= 4; i++) { const y = padT + i / 4 * (h - padT - padB); g.beginPath(); g.moveTo(padL, y); g.lineTo(w - padR, y); g.stroke(); }
  if (!compact) {
    g.fillStyle = ink3; g.font = '11px -apple-system, sans-serif';
    for (let i = 0; i <= 4; i++) {
      const y = padT + i / 4 * (h - padT - padB);
      g.textAlign = 'right'; g.fillText((thi - i / 4 * (thi - tlo)).toFixed(0) + '°', padL - 6, y + 4);
      g.textAlign = 'left'; g.fillText((hhi - i / 4 * (hhi - hlo)).toFixed(0) + '%', w - padR + 6, y + 4);
    }
    g.textAlign = 'center';
    for (let i = 0; i <= 3; i++) { const t = t0 + i / 3 * (t1 - t0); g.fillText(new Date(t).toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', hour12: false }), X(t), h - 6); }
  }
  const plot = (pts, Y, col) => {
    if (!pts.length) return;
    g.strokeStyle = col; g.lineWidth = 2.2; g.lineJoin = 'round'; g.beginPath();
    pts.forEach((p, i) => { const x = X(p[0]), y = Y(p[1]); if (i) { g.lineTo(x, Y(pts[i - 1][1])); g.lineTo(x, y); } else g.moveTo(x, y); });
    g.lineTo(X(now), Y(pts[pts.length - 1][1])); g.stroke();
    const lp = pts[pts.length - 1]; g.fillStyle = col; g.beginPath(); g.arc(X(lp[0]), Y(lp[1]), 3.5, 0, 7); g.fill();
  };
  plot(H, YH, '#2b8cbe'); plot(T, YT, '#ff7a45');
}
function renderHistory() {
  $$('#r-range button').forEach(b => b.setAttribute('aria-pressed', String(+b.dataset.r === range)));
  const n = (cloud.streams.temperature || []).length + (cloud.streams.humidity || []).length;
  $('#r-count').textContent = `共 ${n} 個資料點`;
  drawSeries($('#r-chart'), range, false);
  const items = cloud.feed.slice().reverse();
  $('#r-feed').innerHTML = items.length ? items.map(feedItem).join('') : '<li class="empty">還沒有事件</li>';
  const cmds = cloud.cmds.slice().reverse();
  const shown = []; // 把通風窗的連續命令合併
  for (const c of cmds) {
    const p = shown[shown.length - 1];
    if (p && p.text === c.text && c.from === 'vent' && p.from === 'vent' && p.status === c.status && Math.abs(p.t - c.t) < 2000) { p.n++; p.t = c.t; continue; }
    shown.push(Object.assign({ n: 1 }, c));
  }
  $('#r-cmds').innerHTML = shown.length ? shown.slice(0, 80).map(c => `<tr><td class="mono" style="white-space:nowrap">${hm(c.t)}</td><td class="mono">${esc(c.text)}${c.n > 1 ? ` ×${c.n}` : ''}</td><td><span class="tag ${c.status === '已送出' ? 'ok' : 'bad'}">${esc(c.status)}</span></td></tr>`).join('') : '<tr><td colspan="3" class="empty">還沒有命令</td></tr>';
}

// ───────── 模擬環境 ─────────
const PRESETS = [['舒適', 24, 55], ['炎夏午後', 33, 72], ['寒流來襲', 12, 45], ['梅雨季', 26, 86], ['冷氣房', 21, 40]];
const SCEN = [
  { name: '下班回家', steps: [[0, 'gate', '開門'], [2500, 'infrared', '走進客廳']] },
  { name: '廚房冒煙', steps: [[0, 'climate', [34, 60], '室溫升高'], [6000, 'smoke', '煙霧偵測器響了']] },
  { name: '深夜有人闖入', steps: [[0, 'infrared', '有人在走動'], [3000, 'gate', '大門被打開'], [6000, 'infrared', '又偵測到移動']] },
  { name: '鄰居按遙控器', steps: [[0, 'unknown', '鄰居的遙控器（位址不同，裝置應該不理）']] },
];
let scenTimers = [];
function buildWorld() {
  const t = $('#w-t'), h = $('#w-h');
  t.value = dev.dht.temperature; h.value = dev.dht.humidity;
  const upd = () => { $('#w-to').textContent = t.value + ' °C'; $('#w-ho').textContent = h.value + ' %'; };
  const set = () => { dev.setClimate(+t.value, +h.value); ui.climate = [+t.value, +h.value]; saveUI(); upd(); };
  t.oninput = set; h.oninput = set; upd();
  $('#w-presets').innerHTML = PRESETS.map((p, i) => `<button class="chip" data-p="${i}">${p[0]} ${p[1]}°/${p[2]}%</button>`).join('');
  $$('#w-presets [data-p]').forEach(b => b.onclick = () => { const p = PRESETS[+b.dataset.p]; t.value = p[1]; h.value = p[2]; set(); toast(`室內變成 ${p[1]}°C、${p[2]}%（下一輪上傳就看得到）`); });
  const trig = [['gate', 'door', '開門', '門磁感測器'], ['smoke', 'smoke', '冒煙', '煙霧偵測器'], ['infrared', 'motion', '有人走過', '人體紅外感測器'], ['unknown', 'remote', '鄰居的遙控器', '不在配對名單，應該被忽略']];
  $('#w-trig').innerHTML = trig.map(([k, ic, a, b]) => `<button data-rf="${k}">${svg(ic)}<span>${a}<small>${b}</small></span></button>`).join('');
  $$('[data-rf]').forEach(b => b.onclick = () => { dev.rf(b.dataset.rf); toast(b.dataset.rf === 'unknown' ? '送出鄰居遙控器的無線碼（裝置應該不理它）' : `模擬：${b.textContent.trim().split(/\s/)[0]}`); });
  const qs = [['rf', 'gate', '開門'], ['rf', 'smoke', '冒煙'], ['rf', 'infrared', '有人走過'], ['rf', 'unknown', '鄰居的遙控器'], ['dt', 3, '室溫 +3°C'], ['dt', -3, '室溫 −3°C'], ['dh', 10, '濕度 +10%'], ['dh', -10, '濕度 −10%']];
  $('#h-qs').innerHTML = qs.map((q, i) => `<button class="chip" data-q="${i}">${q[2]}</button>`).join('');
  $$('#h-qs [data-q]').forEach(b => b.onclick = () => {
    const [k, v, label] = qs[+b.dataset.q];
    if (k === 'rf') { dev.rf(v); toast(v === 'unknown' ? '送出鄰居遙控器的無線碼（裝置應該不理它）' : `模擬：${label}`); return; }
    if (k === 'dt') t.value = Math.max(0, Math.min(50, +t.value + v)); else h.value = Math.max(20, Math.min(90, +h.value + v));
    set(); toast(`室內現在 ${t.value}°C、${h.value}%（下一輪上傳就看得到，最多 5.5 秒）`);
  });
  $('#w-scen').innerHTML = SCEN.map((s, i) => `<button class="chip" data-s="${i}">${s.name}</button>`).join('');
  $$('#w-scen [data-s]').forEach(b => b.onclick = () => runScenario(SCEN[+b.dataset.s]));
  $('#w-cable').onclick = () => setCable(!dev.opts.cable);
  $('#w-reboot').onclick = () => reboot();
}
function runScenario(s) {
  scenTimers.forEach(clearTimeout); scenTimers = [];
  const st = $('#w-scen-st');
  st.textContent = `劇本「${s.name}」進行中…`;
  s.steps.forEach(([at, what, ...rest], i) => scenTimers.push(setTimeout(() => {
    if (what === 'climate') { dev.setClimate(...rest[0]); ui.climate = rest[0]; $('#w-t').value = rest[0][0]; $('#w-h').value = rest[0][1]; $('#w-t').oninput(); }
    else dev.rf(what);
    st.textContent = `劇本「${s.name}」：${rest[rest.length - 1]}`;
    if (i === s.steps.length - 1) scenTimers.push(setTimeout(() => st.textContent = `劇本「${s.name}」播放完畢。回首頁看看 App 收到什麼。`, 2500));
  }, at)));
  toast(`開始劇本：${s.name}`);
}
function setCable(on) {
  dev.setCable(on);
  $('#w-cable').setAttribute('aria-checked', String(on));
  toast(on ? '網路線接回去了：裝置下一次重試（最多 5 秒）會連上' : '拔掉網路線：裝置會斷線');
  renderAll();
}
function reboot() {
  dev.boot(); bootWall = Date.now(); termAppend('\n'); ventJob = null;
  dev.setCable(dev.opts.cable);
  toast('裝置重新開機'); renderAll();
}

// ───────── 開發者模式 ─────────
let termBuf = '', termDirty = false, histCmd = [], histIdx = 0;
function ansiToHtml(s) {
  let out = '', cls = null;
  const parts = s.replace(/\r/g, '').split(/\x1b\[([0-9;]*)m/);
  for (let i = 0; i < parts.length; i++) {
    if (i % 2 === 1) { const c = parts[i]; cls = c === '32' ? 'g' : c === '31' ? 'r' : c === '33' ? 'y' : null; continue; }
    if (!parts[i]) continue;
    out += cls ? `<span class="${cls}">${esc(parts[i])}</span>` : esc(parts[i]);
  }
  return out;
}
let pendingAnsi = '';
function termAppend(s) {
  termBuf += s;
  if (termBuf.length > 50000) termBuf = termBuf.slice(-36000);
  termDirty = true;
}
function renderTerm() {
  if (!termDirty) return;
  const el = $('#d-term');
  const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
  el.innerHTML = ansiToHtml(termBuf);
  if (atBottom) el.scrollTop = el.scrollHeight;
  termDirty = false;
}
function buildDev() {
  const f = $('#d-form'), inp = $('#d-in');
  f.onsubmit = e => {
    e.preventDefault();
    const v = inp.value; inp.value = '';
    if (v.trim()) { histCmd.push(v); histIdx = histCmd.length; }
    dev.input(v);
    const el = $('#d-term'); setTimeout(() => el.scrollTop = el.scrollHeight, 60);
  };
  inp.onkeydown = e => {
    if (e.key === 'ArrowUp' && histIdx > 0) { inp.value = histCmd[--histIdx]; e.preventDefault(); }
    if (e.key === 'ArrowDown') { histIdx = Math.min(histCmd.length, histIdx + 1); inp.value = histCmd[histIdx] || ''; e.preventDefault(); }
  };
  const q = ['list_thread', 'list_sem', 'list_mailbox', 'list_timer', 'list_device', 'free', 'ifconfig', 'dht11_read', 'uln2003_forwards', 'beep_open', 'beep_close', 'version', 'help'];
  $('#d-q').innerHTML = q.map(c => `<button type="button" data-c="${c}">${c}</button>`).join('');
  $$('#d-q [data-c]').forEach(b => b.onclick = () => { dev.input(b.dataset.c); const el = $('#d-term'); setTimeout(() => el.scrollTop = el.scrollHeight, 60); });
  const bug = $('#d-bug'); bug.setAttribute('aria-checked', String(ui.bug));
  bug.onclick = () => { ui.bug = !ui.bug; saveUI(); dev.opts.fixNul = !ui.bug; bug.setAttribute('aria-checked', String(ui.bug)); toast(ui.bug ? '改用書上原版回呼：試試先「解除警報」再「＋5°」' : '恢復修正版回呼（補上字串結尾 0）'); };
  $('#d-noise').onclick = () => { dev.noise([0xAA]); toast('送出 1 個雜訊位元組：之後的感測器訊號會錯位，要再送 5 個位元組才會對齊回來'); };
  $('#d-demo').onclick = () => {
    const seq = ['beep_open', 'uln2003_forwards', 'uln2003_backwards', 'beep_close', 'dht11_read', 'list_thread'];
    seq.forEach((c, i) => setTimeout(() => dev.input(c), i * 700));
    const el = $('#d-term'); setTimeout(() => el.scrollTop = el.scrollHeight, seq.length * 700 + 100);
  };
  $('#d-pk').addEventListener('click', e => { const r = e.target.closest('.pk'); if (r) r.classList.toggle('open'); renderPackets(true); });
}
const COLORS = ['#60a5fa', '#f472b6', '#4ade80', '#fbbf24', '#a78bfa', '#f87171', '#22d3ee', '#fb923c', '#a3e635', '#e879f9', '#94a3b8', '#facc15', '#2dd4bf'];
const colorOf = t => COLORS[t.id % COLORS.length];
let lastCpu = null;
function renderThreads() {
  const K = dev.k;
  const now = K.tick;
  const cur = new Map(K.threads.map(t => [t.name + t.id, t.cpu]));
  const prev = lastCpu || { tick: now - 1, map: new Map() };
  const dt = Math.max(1, now - prev.tick);
  const rows = K.threads.slice().sort((a, b) => a.prio - b.prio || a.id - b.id).map(t => {
    const c = Math.min(100, Math.max(0, (t.cpu - (prev.map.get(t.name + t.id) ?? t.cpu)) / dt * 100));
    const st = K.current === t && t.state === 'ready' && t !== K.idle ? ['st-run', '執行中'] : t.state === 'ready' ? ['st-ready', '就緒'] : ['st-suspend', t.waitOn ? '等 ' + t.waitOn.name : '睡眠'];
    return `<tr><td><span style="color:${colorOf(t)}">■</span> ${esc(t.name)}</td><td>${t.prio}</td><td class="${st[0]}">${esc(st[1])}</td><td>${c.toFixed(1)}%</td><td><div class="bar"><i style="width:${t.maxUse}%"></i></div></td></tr>`;
  });
  $('#d-thr').innerHTML = rows.join('');
  if (!lastCpu || now - lastCpu.tick > 1000) lastCpu = { tick: now, map: cur };
  const idleShare = dev.k.idle ? (dev.k.idle.cpu - (prev.map.get('tidle' + dev.k.idle.id) ?? dev.k.idle.cpu)) / dt : 1;
  $('#d-cpu').textContent = Math.max(0, Math.min(100, (1 - idleShare) * 100)).toFixed(1);
  $('#d-tick').textContent = now.toLocaleString();
  $('#d-sw').textContent = K.switches.toLocaleString();
  $('#d-heap').textContent = K.heap.used.toLocaleString();
}
function renderGantt() {
  const c = $('#d-gantt'); const f = fitCanvas(c); if (!f) return;
  const { g, w, h } = f, K = dev.k;
  const thr = K.threads.slice().sort((a, b) => a.prio - b.prio || a.id - b.id);
  const left = 64, rowH = Math.min(16, (h - 14) / thr.length), span = 3000;
  g.font = '10px ui-monospace, Menlo, monospace'; g.textBaseline = 'middle';
  thr.forEach((t, i) => {
    const y = 4 + i * rowH;
    g.fillStyle = '#8a96a6'; g.fillText(t.name, 4, y + rowH / 2);
    g.fillStyle = '#11161c'; g.fillRect(left, y + 1, w - left - 4, rowH - 2);
  });
  const px = (w - left - 4) / span;
  const rowOf = new Map(thr.map((t, i) => [t.id, i]));
  for (let k = 0; k < span; k++) {
    const tick = K.tick - span + 1 + k; if (tick < 1) continue;
    const id = K.gantt[tick % K.ganttLen];
    const r = rowOf.get(id); if (r === undefined) continue;
    const t = thr[r];
    g.fillStyle = t === K.idle ? '#26303b' : colorOf(t);
    g.fillRect(left + k * px, 4 + r * rowH + 2, Math.max(1, px), rowH - 4);
  }
  g.fillStyle = '#5b6675'; g.fillText('−3 s', left, h - 6); g.textAlign = 'right'; g.fillText('現在', w - 6, h - 6); g.textAlign = 'left';
}
const LOGIC = [['PF9', 'LED0 心跳', '#f87171'], ['PG7', '蜂鳴器', '#fbbf24'], ['PD0', '馬達 IN1', '#60a5fa'], ['PD1', '馬達 IN2', '#60a5fa'], ['PD14', '馬達 IN3', '#60a5fa'], ['PD15', '馬達 IN4', '#60a5fa'], ['PG1', 'DHT11 DATA', '#4ade80']];
function renderLogic() {
  const c = $('#d-logic'); const f = fitCanvas(c); if (!f) return;
  const { g, w, h } = f, K = dev.k, span = 4000, left = 92;
  const rowH = (h - 16) / LOGIC.length;
  g.font = '10.5px -apple-system, sans-serif'; g.textBaseline = 'middle';
  LOGIC.forEach(([pin, label, col], i) => {
    const y0 = 4 + i * rowH, hi = y0 + 4, lo = y0 + rowH - 4;
    g.fillStyle = '#8a96a6'; g.fillText(pin, 4, y0 + rowH / 2 - 6); g.fillStyle = '#5b6675'; g.fillText(label, 4, y0 + rowH / 2 + 7);
    const hist = dev.pins.hist[pin] || [];
    const X = t => left + (t - (K.tick - span)) / span * (w - left - 6);
    let lvl = 0; for (const [t, v] of hist) { if (t <= K.tick - span) lvl = v; }
    g.strokeStyle = col; g.lineWidth = 1.5; g.beginPath();
    let x = left, y = lvl ? hi : lo; g.moveTo(x, y);
    for (const [t, v] of hist) { if (t <= K.tick - span) continue; const xx = X(t); g.lineTo(xx, y); y = v ? hi : lo; g.lineTo(xx, y); }
    g.lineTo(w - 6, y); g.stroke();
  });
  g.fillStyle = '#5b6675'; g.fillText('−4 s', left, h - 6); g.textAlign = 'right'; g.fillText('現在', w - 6, h - 6); g.textAlign = 'left';
}
function renderIPC() {
  const K = dev.k;
  const s = K.sems.map(x => `<div><span>${esc(x.name)}</span><span>號誌 值=${x.value}</span>${x.queue.length ? `<span class="w">等待：${x.queue.map(t => esc(t.name)).join('、')}</span>` : ''}</div>`).join('');
  const m = K.mailboxes.map(x => `<div><span>${esc(x.name)}</span><span>信箱 ${x.items.length}/${x.size}</span>${x.queue.length ? `<span class="w">等待：${x.queue.map(t => esc(t.name)).join('、')}</span>` : ''}</div>`).join('');
  const mu = K.mutexes.map(x => `<div><span>${esc(x.name)}</span><span>互斥鎖 ${x.owner ? '持有：' + esc(x.owner.name) : '空閒'}</span></div>`).join('');
  $('#d-ipc').innerHTML = s + m + mu + `<div style="border:0;color:#8a96a6;padding-top:8px;font-family:var(--font)">rx_sem：UART3 每收到 1 個位元組，中斷就釋放一次，叫醒 serial 執行緒。mbox0/etxmb/erxmb：lwIP 網路堆疊的執行緒之間傳封包。</div>`;
}
let lastDhtDrawn = null;
function renderDHT() {
  const r = dev.dht.last;
  if (!r) { $('#d-dht-t').textContent = '還沒讀過'; return; }
  if (lastDhtDrawn === r && $('#d-wave').width) return;
  lastDhtDrawn = r;
  $('#d-dht-t').textContent = `${r.temperature}°C / ${r.humidity}% · 共讀 ${dev.dht.reads} 次`;
  const c = $('#d-wave'); const f = fitCanvas(c); if (!f) return;
  const { g, w, h } = f;
  // 畫回應＋40 位元（跳過前面 19ms 的起始訊號）
  const start = 19000 - 60, end = r.totalUs;
  const X = us => 4 + (us - start) / (end - start) * (w - 8);
  g.strokeStyle = '#4ade80'; g.lineWidth = 1.3; g.beginPath();
  let y = h - 20;
  g.moveTo(4, y);
  for (const [us, v] of r.edges) { if (us < start) { y = v ? 14 : h - 20; continue; } g.lineTo(X(us), y); y = v ? 14 : h - 20; g.lineTo(X(us), y); }
  g.lineTo(w - 4, y); g.stroke();
  g.fillStyle = '#8a96a6'; g.font = '10px -apple-system, sans-serif';
  g.fillText('…主機拉低 19ms（起始訊號）後放開 → 感測器回應 → 40 位元：高電位短=0、長=1', 6, h - 5);
  $('#d-bits').innerHTML = r.bits.map((b, i) => `<span class="${b ? 'one' : ''}" title="第 ${i + 1} 位元">${b}</span>`).join('');
  const names = ['濕度整數', '濕度小數', '溫度整數', '溫度小數', '校驗和'];
  const ok = ((r.frame[0] + r.frame[1] + r.frame[2] + r.frame[3]) & 255) === r.frame[4];
  $('#d-bytes').innerHTML = r.frame.map((b, i) => `<div>${b}<small>${names[i]}</small></div>`).join('') + `<div style="grid-column:span 5;text-align:left;color:${ok ? '#4ade80' : '#f87171'}">校驗和 ${ok ? '正確' : '錯誤'}：${r.frame.slice(0, 4).join(' + ')} = ${r.frame[4]}</div>`;
  $('#d-bits').style.gridTemplateColumns = 'repeat(20, 1fr)';
}
function pktSummary(p) {
  const b = p.bytes;
  if (p.type === 'PUBLISH') {
    const x = MQTT.parsePublish(b);
    if (x.topic === '$dp') { const n = (x.payload[1] << 8) | x.payload[2]; return `$dp　type ${x.payload[0]}　${new TextDecoder().decode(x.payload.slice(3, 3 + n))}`; }
    return `${x.topic.slice(0, 14)}…　“${new TextDecoder().decode(x.payload)}”`;
  }
  if (p.type === 'CONNECT') return 'client=' + IDS_SHOW + '　keepalive 30 秒';
  if (p.type === 'CONNACK') return b[3] === 0 ? '連線接受' : '拒絕 ' + b[3];
  if (p.type === 'PUBACK') return '收到確認';
  if (p.type === 'PINGREQ') return '我還在（每 20 秒）';
  if (p.type === 'PINGRESP') return '收到';
  return '';
}
const IDS_SHOW = '100000001';
let pkSig = '';
function renderPackets(force) {
  const list = dev.wire.slice(-60).reverse();
  const sig = list.length + ':' + (list[0] ? list[0].t : 0);
  if (!force && sig === pkSig) return;
  pkSig = sig;
  const el = $('#d-pk');
  const open = new Set($$('.pk.open', el).map(e => e.dataset.k));
  el.innerHTML = list.length ? list.map(p => {
    const k = p.t + p.dir + p.type + p.bytes.length;
    return `<div class="pk ${open.has(k) ? 'open' : ''}" data-k="${k}"><div class="h"><span class="dir ${p.dir}">${p.dir === 'up' ? '↑' : '↓'}</span><span class="muted">${(p.t / 1000).toFixed(3)}s</span><span class="ty ${p.dir}">${p.type}</span><span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(pktSummary(p))}</span></div>${open.has(k) ? `<pre>${MQTT.hex(p.bytes)}\n（${p.bytes.length} 位元組；↑ 裝置→雲端、↓ 雲端→裝置）</pre>` : ''}</div>`;
  }).join('') : '<div class="muted" style="font-size:12px;padding:6px">還沒有封包（裝置開機約 7 秒後連上）</div>';
}
function renderU3() {
  const log = dev.uart3.log.slice(-48);
  if (!log.length) { $('#d-u3').innerHTML = '<span class="muted">還沒收到資料。到「模擬環境」觸發感測器。</span>'; return; }
  $('#d-u3').innerHTML = log.map(([, b]) => `<span class="${b === 0xFD || b === 0xDF ? 'fr' : b === 0xAA ? 'bad' : ''}">${b.toString(16).toUpperCase().padStart(2, '0')}</span>`).join(' ') +
    `<div style="color:#8a96a6;margin-top:6px;font-family:var(--font)">FD 開頭、DF 結尾，中間是感測器位址與按鍵值；每個位元組約 1.04 ms</div>`;
}
function renderMotor() {
  const m = dev.motor;
  const est = ui.ventSteps;
  $('#d-motor').innerHTML = `<div><span>線圈</span><span>${m.coils.map((c, i) => `<b style="color:${c ? '#60a5fa' : '#3a4655'}">IN${i + 1}</b>`).join(' ')}</span></div>
    <div><span>淨步數</span><span>${m.steps}（正轉 ${m.fwd}、反轉 ${m.back}）</span></div>
    <div><span>輸出軸</span><span>${m.shaftDeg.toFixed(2)}°（轉子 ${m.rotorDeg}°）</span></div>
    <div><span>App 推算</span><span>${est} 步 = ${(est * 360 / 2048).toFixed(2)}°</span>${est !== m.steps ? `<span class="w">差 ${est - m.steps} 步</span>` : ''}</div>
    <div style="border:0;color:#8a96a6;font-family:var(--font)">正轉後立刻反轉，第一拍轉子已經在那個線圈上，不會動——所以每換一次方向少走 1 步，App 推算的角度會慢慢偏掉。</div>`;
}

// ───────── 事件串接 ─────────
dev.on('uart1', s => termAppend(s));
dev.on('pin', p => {
  if (p.name === 'PF9') { $('#h-led').classList.toggle('on', p.v === 0); }
});
dev.on('reboot-request', () => setTimeout(reboot, 50));
cloud.on('point', p => {
  if (SENSORS[p.id]) {
    ui.alarm = { key: p.id, t: p.t }; saveUI();
    cloud.addFeed('alarm', SENSORS[p.id].verb, { sensor: p.id });
    renderHero(); renderSensors(); renderFeed();
    if (tab === 'home') { const hr = $('#h-hero').getBoundingClientRect(); if (hr.top < 0 || hr.top > innerHeight - 80) $('#h-hero').scrollIntoView({ behavior: 'smooth', block: 'start' }); }
    else toast('警報：' + SENSORS[p.id].verb);
    if (navigator.vibrate) try { navigator.vibrate(200); } catch (e) { }
  } else if (tab === 'home') renderClimate();
  if (tab === 'history') renderHistory();
});
cloud.on('online', () => renderAll());
cloud.on('feed', () => { if (tab === 'home') renderFeed(); });

function renderAll() {
  renderHeader();
  if (tab === 'home') { renderHero(); renderClimate(); renderSensors(); renderVent(); renderFeed(); }
  if (tab === 'history') renderHistory();
  if (tab === 'dev') renderDevAll(true);
}
function renderDevAll(force) {
  renderTerm(); renderThreads(); renderGantt(); renderLogic(); renderIPC(); renderDHT(); renderPackets(force); renderU3(); renderMotor();
}

// ───────── 主迴圈：每 50ms 讓虛擬裝置往前跑（1 tick = 1 ms，與真實時間同步）─────────
let lastT = performance.now();
setInterval(() => {
  const now = performance.now();
  const dt = Math.min(5000, Math.round(now - lastT));
  lastT += dt;
  if (dt > 0) dev.run(dt);
  cloud.checkOnline();
}, 50);
let frame = 0, lastState = '';
function loop() {
  frame++;
  const st = deviceState() + (ui.alarm ? 'A' : '');
  if (st !== lastState) { lastState = st; renderHeader(); if (tab === 'home') renderHero(); }
  if (tab === 'dev') { renderTerm(); if (frame % 6 === 0) renderDevAll(false); }
  if (frame % 60 === 0) { if (tab === 'home') { renderSensors(); renderFeed(); renderClimate(); if (!ui.alarm) renderHero(); } renderHeader(); }
  requestAnimationFrame(loop);
}
window.addEventListener('resize', () => renderAll());
$('#r-range').addEventListener('click', e => { const b = e.target.closest('button'); if (b) { range = +b.dataset.r; renderHistory(); } });
$('#r-clear').onclick = () => { if (confirm('清除這個瀏覽器裡的雲端紀錄（溫濕度、事件、命令）？')) { cloud.clear(); renderAll(); toast('已清除'); } };

buildNav(); buildWorld(); buildDev();
termAppend(dev.out);
go(location.hash.slice(1) || 'home', true);
requestAnimationFrame(loop);
if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => { });
window.__rtguard = { dev, cloud, ui };
void fmtThreads; void RF_CODES;
