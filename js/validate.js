// 驗證：用跟 Renode 錄製時相同的操作順序跑網頁模擬器，逐項和真韌體的軌跡比較
// 瀏覽器（validate.html）與 Node（離線報告）共用
import { Device, fmtThreads } from './firmware.js';
import { Cloud } from './cloud.js';
import { MQTT } from './periph.js';

const A = s => s.replace(/\x1b\[[0-9;]*m/g, '').replace(/\r/g, '');
const lines = s => A(s).replace(/msh \/>/g, '\n').split('\n').filter(l => l.trim());
const normHost = l => l.replace(/HOST = '[^']*'/, "HOST = '<雲端>'");
const hex = b => [...b].map(x => x.toString(16).padStart(2, '0')).join('');

function mk(opts) {
  let dev;
  const cloud = new Cloud({ now: () => (dev ? dev.k.tick : 0) });
  dev = new Device(Object.assign({ cloud }, opts));
  const cmd = (line, ms = 300) => { const n0 = dev.out.length; dev.input(line); dev.run(ms); return lines(dev.out.slice(n0)).filter(l => l.trim() !== line); };
  const wait = ms => dev.run(ms);
  const snap = () => ({ beep: !!dev.pins.read('PG7'), steps: dev.motor.steps, fwd: dev.motor.fwd, back: dev.motor.back });
  return { dev, cloud, cmd, wait, snap };
}
// 表格列 → 欄位（忽略欄寬）
const rows = ls => ls.filter(l => !/^-+ /.test(l) && !/^(thread|semaphore|mutex|mailbox|timer|device)\b/.test(l) && !l.startsWith('current tick')).map(l => l.trim().split(/\s{1,}/));

export function runSim() {
  // ── 第 11 章設定（不自動上傳溫濕度），重現 capture_ch11.py 的操作 ──
  const S = mk({ autoUpload: false });
  const r = { ch11: {}, ch10: {} };
  const bootOut = S.dev.out;
  r.ch11.boot_banner = lines(bootOut).slice(0, 6);
  // 等到連上（實機腳本：等 ifconfig LINK_UP 後再等 MQTT）
  let t = 0; while (!S.dev.mq.connected && t < 30000) { S.wait(10); t += 10; }
  r.ch11.connected_s = S.dev.k.tick / 1000;
  r.ch11.mqtt_boot_log = lines(S.dev.out).filter(l => /\[(D|I|E)\/(mqtt|onenet\.mqtt)\]/.test(l)).slice(0, 13).map(normHost);
  S.wait(2000);
  const msh = {};
  for (const c of ['version', 'list_thread', 'list_sem', 'list_mutex', 'list_event', 'list_mailbox', 'list_msgqueue', 'list_mempool', 'list_timer', 'list_device', 'free', 'help']) msh[c] = S.cmd(c);
  r.ch11.msh = msh;
  const ev = [];
  for (const s of ['gate', 'gate', 'smoke', 'unknown', 'infrared']) {
    const n0 = S.dev.out.length; S.dev.rf(s); S.wait(2500);
    ev.push({ ev: 'rf433', sensor: s, uart: lines(S.dev.out.slice(n0)), hw: S.snap() });
  }
  for (const c of ['beepclose', 'forward', 'forward', 'backward', 'backward', 'forward', 'beepopen', 'beepclose', 'forwardxyz', 'beepclose']) {
    const n0 = S.dev.out.length; S.cloud.sendCmd(c); S.wait(2500);
    ev.push({ ev: 'cmd', data: c, uart: lines(S.dev.out.slice(n0)).map(l => l.replace(/\$creq\/[0-9a-f-]{36}/, '$creq/<uuid>')), hw: S.snap() });
  }
  for (const c of ['beep_open', 'uln2003_forwards', 'beep_close']) { const out = S.cmd(c, 2500); ev.push({ ev: 'msh', cmd: c, uart: out, hw: S.snap() }); }
  r.ch11.events = ev;
  r.ch11.list_thread_end = S.cmd('list_thread');
  r.ch11.packets = S.dev.wire.map(w => ({ t: w.t / 1000, dir: w.dir, type: w.type, bytes: w.bytes }));

  // ── 整合版（自動上傳溫濕度），重現 capture_ch10.py ──
  const D = mk({ autoUpload: true });
  const reads = [];
  for (const [tt, hh] of [[27, 56], [31, 68], [0, 20], [50, 90]]) { D.dev.setClimate(tt, hh); reads.push({ set: [tt, hh], uart: D.cmd('dht11_read').filter(l => l.startsWith('Temperature')) }); }
  D.dev.setClimate(27, 56);
  const ups = [];
  let n = 0, guard = 0;
  const seen = new Set();
  D.cloud.on('point', p => ups.push({ ds: p.id, v: p.v, t: p.t / 1000 }));
  while (n < 9 && guard++ < 200000) {
    D.wait(10);
    const tCount = ups.filter(u => u.ds === 'temperature').length;
    if (tCount > n) { n = tCount; if (n === 3 && !seen.has(3)) { seen.add(3); D.dev.setClimate(31, 68); } if (n === 6 && !seen.has(6)) { seen.add(6); D.dev.setClimate(24, 45); } }
  }
  r.ch10.reads = reads; r.ch10.uploads = ups;
  r.ch10.list_thread = D.cmd('list_thread');
  r.ch10.packets = D.dev.wire.map(w => ({ t: w.t / 1000, dir: w.dir, type: w.type, bytes: w.bytes }));
  return r;
}

const fmt = v => typeof v === 'string' ? v : JSON.stringify(v);
export function compare(real, sim) {
  const C = [];
  const add = (group, name, realV, simV, status, note = '') => C.push({ group, name, real: fmt(realV), sim: fmt(simV), status, note });
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const R = real.ch11, S = sim.ch11;

  // 1 開機
  const rb = R.boot_banner.map(l => l.replace(/build .*/, 'build <日期>')), sb = S.boot_banner.map(l => l.replace(/build .*/, 'build <日期>'));
  add('開機', '開機畫面（RT-Thread 標誌、lwIP、SAL 訊息）', rb.join(' | '), sb.join(' | '), same(rb, sb) ? 'pass' : 'fail', '建置日期不比');
  const rl = R.mqtt_boot_log.map(normHost);
  add('開機', '連雲端的過程：第一次失敗 → 5 秒後重試 → 成功（13 行記錄依序）', rl.join(' ⏎ '), S.mqtt_boot_log.join(' ⏎ '), same(rl, S.mqtt_boot_log) ? 'pass' : 'fail', '雲端位址不同（實機連替代 OneNET，網頁連模擬雲端），已正規化');
  const dc = Math.abs(R.mqtt_connected_vt_s - S.connected_s);
  add('開機', '開機到 MQTT 連上的時間', R.mqtt_connected_vt_s.toFixed(2) + ' 秒（Renode 虛擬時間，含監控台查詢延遲）', S.connected_s.toFixed(2) + ' 秒', dc < 0.6 ? 'pass' : 'warn', '允許 ±0.6 秒');

  // 2 msh 物件
  const thr = ls => rows(ls).map(c => [c[0], c[1], c[4]]).sort();
  add('作業系統物件', 'list_thread：執行緒名稱、優先權、堆疊大小', thr(R.msh.list_thread), thr(S.msh.list_thread), same(thr(R.msh.list_thread), thr(S.msh.list_thread)) ? 'pass' : 'fail');
  const thrSt = ls => rows(ls).map(c => [c[0], c[2]]).sort();
  add('作業系統物件', 'list_thread：每條執行緒的狀態（ready/suspend）', thrSt(R.msh.list_thread), thrSt(S.msh.list_thread), same(thrSt(R.msh.list_thread), thrSt(S.msh.list_thread)) ? 'pass' : 'warn');
  const thrMax = ls => rows(ls).map(c => [c[0], c[5]]).sort();
  add('作業系統物件', 'list_thread：堆疊峰值（max used）', thrMax(R.msh.list_thread_end || R.msh.list_thread), thrMax(S.list_thread_end), 'info', '網頁版是用實測值校準的，不是算出來的——只確認表格一致，不算驗證');
  for (const k of ['list_sem', 'list_mutex', 'list_mailbox', 'list_device']) {
    const a = rows(R.msh[k]), b = rows(S.msh[k]);
    add('作業系統物件', k, a, b, same(a, b) ? 'pass' : 'fail');
  }
  const tm = ls => rows(ls).map(c => [c[0], c[1]]).filter(c => ['main', 'tcpip', 'phy', 'mqtt0'].includes(c[0])).sort();
  add('作業系統物件', 'list_timer：main 0.5 秒、tcpip 0.1 秒、phy 1 秒、mqtt0 20 秒的週期', tm(R.msh.list_timer), tm(S.msh.list_timer), same(tm(R.msh.list_timer), tm(S.msh.list_timer)) ? 'pass' : 'fail');
  const hl = ls => ls.filter(l => / - /.test(l)).map(l => l.split(' - ')[0].trim());
  const sh = hl(S.msh.help).filter(x => x !== 'dht11_read');
  add('作業系統物件', 'help：指令清單與順序', hl(R.msh.help).join(', '), sh.join(', '), same(hl(R.msh.help), sh) ? 'pass' : 'fail', '網頁版多一個第 10 章的 dht11_read，比對時排除');
  const fr = ls => ls.find(l => l.startsWith('total memory'));
  add('作業系統物件', 'free：記憶體總量', fr(R.msh.free), fr(S.msh.free), fr(R.msh.free) === fr(S.msh.free) ? 'pass' : 'fail');
  add('作業系統物件', 'free：已使用記憶體', R.msh.free.find(l => l.startsWith('used')), S.msh.free.find(l => l.startsWith('used')), 'info', '網頁版用這個實測值校準，不算驗證');
  add('作業系統物件', 'version', R.msh.version.map(l => l.replace(/build .*/, 'build <日期>')), S.msh.version.map(l => l.replace(/build .*/, 'build <日期>')), same(R.msh.version.map(l => l.replace(/build .*/, '')), S.msh.version.map(l => l.replace(/build .*/, ''))) ? 'pass' : 'fail');

  // 3 事件：433MHz、雲端命令、msh 控制
  R.events.forEach((e, i) => {
    const s = S.events[i];
    const label = e.ev === 'rf433' ? `433MHz：${e.sensor}` : e.ev === 'cmd' ? `雲端命令：${e.data}` : `msh：${e.cmd}`;
    const ok1 = same(e.uart, s.uart);
    add('事件與輸出', label + '（序列埠輸出）', e.uart.join(' ⏎ ') || '（沒有輸出）', s.uart.join(' ⏎ ') || '（沒有輸出）', ok1 ? 'pass' : 'fail');
    const rh = { beep: e.hw.beep, steps: e.hw.steps, fwd: e.hw.fwd, back: e.hw.back }, sh2 = s.hw;
    add('事件與輸出', label + '（蜂鳴器、馬達淨步數/正轉/反轉）', rh, sh2, same(rh, sh2) ? 'pass' : 'fail');
  });

  // 4 MQTT 封包
  const rp = R.packets, sp = S.packets;
  const rc = rp.find(p => p.type === 'CONNECT').hex, scb = sp.find(p => p.type === 'CONNECT').bytes;
  const svh = hex(scb.slice(2, 12));
  add('MQTT 封包', 'CONNECT：協定 MQTT 3.1.1、旗標 0xC2（帳號＋密碼＋clean session）、keepalive 30 秒', rc.varHeader, svh, rc.varHeader === svh ? 'pass' : 'fail', '識別碼與密碼不比（實機是書上範例帳號）');
  const pubs = ps => ps.filter(p => p.type === 'PUBLISH' && p.dir === 'up').map(p => typeof p.hex === 'string' ? p.hex : hex(p.bytes));
  const rpu = pubs(rp), spu = pubs(sp);
  add('MQTT 封包', `$dp 上傳封包逐位元組（${rpu.length} 個）`, rpu.join(' '), spu.join(' '), same(rpu, spu) ? 'pass' : 'fail', 'QoS1、封包編號 0、type 3 JSON');
  const acks = ps => [...new Set(ps.filter(p => ['PUBACK', 'CONNACK', 'PINGREQ', 'PINGRESP'].includes(p.type)).map(p => p.type + ':' + (typeof p.hex === 'string' ? p.hex : hex(p.bytes))))].sort();
  add('MQTT 封包', 'CONNACK / PUBACK / PINGREQ / PINGRESP 位元組', acks(rp), acks(sp), same(acks(rp), acks(sp)) ? 'pass' : 'fail');
  const downs = ps => ps.filter(p => p.type === 'PUBLISH' && p.dir === 'down').map(p => {
    if (typeof p.hex === 'object') return [p.hex.fixed.slice(0, 2), p.hex.topicLen, p.hex.payload];
    const x = MQTT.parsePublish(p.bytes); return [hex(p.bytes.slice(0, 1)), x.topic.length, new TextDecoder().decode(x.payload)];
  });
  add('MQTT 封包', '$creq 下發命令（QoS0 標頭、主題長度 42、內容）', downs(rp), downs(sp), same(downs(rp), downs(sp)) ? 'pass' : 'fail', 'uuid 每次不同，不比');
  const pingGap = ps => { const t = ps.filter(p => p.type === 'PINGREQ').map(p => p.t); const c = ps.find(p => p.type === 'CONNACK').t; return [t[0] - c, ...t.slice(1).map((x, i) => x - t[i])].map(x => +x.toFixed(2)); };
  const rg = pingGap(rp), sg = pingGap(sp);
  add('MQTT 封包', '心跳 PINGREQ 間隔', rg.join('、') + ' 秒', sg.join('、') + ' 秒', rg.every((x, i) => Math.abs(x - (sg[i] ?? 0)) < 0.5) ? 'pass' : 'warn', '允許 ±0.5 秒');

  // 5 第 10 章
  const R10 = real.ch10, S10 = sim.ch10;
  R10.reads.forEach((rr, i) => add('溫濕度（第 10 章）', `dht11_read，感測器設 ${rr.set[0]}°C/${rr.set[1]}%`, rr.uart, S10.reads[i].uart, same(rr.uart, S10.reads[i].uart) ? 'pass' : 'fail'));
  const seq = us => us.filter(u => u.ds).map(u => u.ds[0] + u.v);
  add('溫濕度（第 10 章）', '上傳順序與數值（9 輪，中途改兩次溫濕度）', seq(R10.uploads).join(' '), seq(S10.uploads).join(' '), same(seq(R10.uploads), seq(S10.uploads)) ? 'pass' : 'fail', 'h=濕度、t=溫度');
  const per = (ps, key) => { const t = ps.filter(p => p.type === 'PUBLISH' && p.dir === 'up' && (typeof p.hex === 'string' ? p.hex : hex(p.bytes)).includes(key)).map(p => p.t); return t.slice(1).map((x, i) => x - t[i]); };
  const TK = hex(new TextEncoder().encode('temperature')), HK = hex(new TextEncoder().encode('humidity'));
  const rpT = per(R10.packets, TK), spT = per(S10.packets, TK);
  const avg = a => a.reduce((x, y) => x + y, 0) / a.length;
  add('溫濕度（第 10 章）', '上傳週期（溫度封包間隔平均）', avg(rpT).toFixed(3) + ' 秒（' + rpT.map(x => x.toFixed(3)).join('、') + '）', avg(spT).toFixed(3) + ' 秒', Math.abs(avg(rpT) - avg(spT)) < 0.05 ? 'pass' : 'warn', '允許 ±0.05 秒；= 讀感測器約 23ms＋0.5 秒＋5 秒');
  const gaps = ps => { const h = ps.filter(p => p.type === 'PUBLISH' && p.dir === 'up'); const o = []; for (let i = 0; i < h.length - 1; i++) { const a = typeof h[i].hex === 'string' ? h[i].hex : hex(h[i].bytes), b = typeof h[i + 1].hex === 'string' ? h[i + 1].hex : hex(h[i + 1].bytes); if (a.includes(HK) && b.includes(TK)) o.push(h[i + 1].t - h[i].t); } return o; };
  const rgp = gaps(R10.packets), sgp = gaps(S10.packets);
  add('溫濕度（第 10 章）', '濕度封包 → 溫度封包的間隔', rgp.map(x => x.toFixed(3)).join('、') + ' 秒', avg(sgp).toFixed(3) + ' 秒', Math.abs(avg(rgp) - avg(sgp)) < 0.05 ? 'pass' : 'warn',
    '程式寫的是延遲 0.5 秒，網頁版照程式；實機封包時間是主機時鐘，濕度封包常晚 0.1–0.2 秒才出去。Renode 記錄也顯示每輪 DHT11 起始訊號出現兩次。原因還沒查明（可能是 Renode 時間同步或虛擬 DHT11 模型造成），列為已知差異');
  const tl = ls => rows(ls).map(c => [c[0], c[1], c[4]]).filter(c => c[0] === 'onenet_s');
  add('溫濕度（第 10 章）', '上傳執行緒 onenet_send：優先權 1、堆疊 2048', tl(R10.msh.list_thread_upload), tl(S10.list_thread), same(tl(R10.msh.list_thread_upload), tl(S10.list_thread)) ? 'pass' : 'fail');
  return C;
}

export async function runValidation(traceUrlOrObj) {
  const real = typeof traceUrlOrObj === 'string' ? await (await fetch(traceUrlOrObj)).json() : traceUrlOrObj;
  const t0 = (typeof performance !== 'undefined' ? performance.now() : Date.now());
  const sim = runSim();
  const checks = compare(real, sim);
  const ms = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
  return { checks, ms, real };
}
export { fmtThreads };
