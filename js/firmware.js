// 居安守護器的「韌體」：在瀏覽器裡模擬跑在 STM32F407 + RT-Thread 3.1.2 上的程式行為
// 自行撰寫（不含書上原始碼）。行為對照：
//   第 11 章智慧保全系統韌體（433MHz→UART3→號誌→解析執行緒、蜂鳴器、ULN2003、OneNET 上傳/下發）
//   第 10 章環境擷取韌體（DHT11 讀取、最高優先權上傳任務每 5.5 秒）
//   RT-Thread 的 FinSH/msh 指令輸出格式（Apache-2.0）
// 整合版與書上不同處：第 10 章上傳任務改成開機自動啟動、共用第 11 章的 OneNET 連線（見 about）。
import { Kernel, FOREVER, ETIMEOUT } from './kernel.js';
import { Pins, DHT11, UART, Stepper, RF_CODES, MQTT, textDecoder } from './periph.js';

export const BUILD_DATE = 'Dec 13 2026';
export const IDS = { dev: '100000001', pro: '200001', auth: 'demo-auth-0001', host: '203.0.113.10', port: 6002 };

const C = { G: '\x1b[32m', R: '\x1b[31m', Y: '\x1b[33m', N: '\x1b[0m' };

export class Device {
  constructor(opts = {}) {
    this.opts = Object.assign({ autoUpload: true, fixNul: true, cable: true, linkUpMs: 2000 }, opts);
    this.cloud = opts.cloud || null;            // 有 receive(bytes, dev) 方法的物件
    this.listeners = {};
    this.dht = new DHT11();
    if (opts.climate) this.dht.set(opts.climate[0], opts.climate[1]);
    this.boot();
  }
  on(ev, fn) { (this.listeners[ev] ||= []).push(fn); }
  emit(ev, d) { (this.listeners[ev] || []).forEach(f => f(d)); }

  // ───────── 開機 ─────────
  boot() {
    const K = this.k = new Kernel();
    const dev = this;
    this.out = '';
    this.pins = new Pins(K);
    this.uart3 = new UART(K, 'uart3', 9600);
    this.motor = this.motor || new Stepper(K);   // 馬達的實體位置不會因為重開機而歸零
    this.motor.k = K;
    this.wire = [];                 // 網路線上的 MQTT 封包紀錄
    this.flag = 0;                  // onenet_init_flg
    this.mq = { connected: false, tickPing: 0, readbuf: new Uint8Array(2048), sockN: 0, sel: null, started: false };
    this.counters = { gate: 1, smoke: 1, infrared: 1 };
    this.linkUp = false;
    this.inputQ = [];
    K.on('pin', p => this.emit('pin', p));
    K.on('motor', m => this.emit('motor', m));
    K.on('uart3', b => this.emit('uart3', b));
    K.on('thread', t => this.emit('thread', t));

    // 系統物件（建立順序同實機，list_* 由新到舊列出）
    this.heapSem = K.sem('heap', 1);
    K.mutex('mu0'); K.mutex('fslock'); K.mutex('sal_lock');
    K.device('pin', 'Miscellaneous Device', 0);
    this.uart1 = K.device('uart1', 'Character Device', 2);
    this.uart3dev = K.device('uart3', 'Character Device', 0);
    K.malloc(14888);                // 開機時各元件已配置的記憶體（依實測 free 校準的估計值）

    const main = K.thread('main', function* () { yield* dev.mainEntry(); }, null, 0x800, 10, 15, { dynamic: false, sp: 0x150, maxUse: 33, kind: 'sys' });
    const idle = K.thread('tidle', function* () { while (true) yield K.delay(1e9); }, null, 0x400, 31, 10, { dynamic: false, sp: 0x64, maxUse: 14, kind: 'sys' });
    K.idle = idle;
    // lwIP 網路堆疊的三條執行緒與信箱
    this.erxmb = K.mailbox('erxmb', 8); this.etxmb = K.mailbox('etxmb', 8);
    const erx = K.thread('erx', function* () { while (true) { const f = yield K.recv(dev.erxmb); K.send(dev.mbox0, { kind: 'rx', bytes: f }); } }, null, 0x400, 12, 16, { sp: 0xb4, maxUse: 48, kind: 'net' });
    const etx = K.thread('etx', function* () { while (true) { const f = yield K.recv(dev.etxmb); dev.wireOut(f); } }, null, 0x400, 12, 16, { sp: 0xac, maxUse: 16, kind: 'net' });
    this.mbox0 = K.mailbox('mbox0', 8);
    const tcpip = K.thread('tcpip', function* () {
      while (true) {
        const m = yield K.recv(dev.mbox0, 100);          // 100 ms 一次 TCP 計時器
        if (m === ETIMEOUT || !m) continue;
        if (m.kind === 'tx') K.send(dev.etxmb, m.bytes);
        else if (m.kind === 'rx' && dev.mq.sel) K.send(dev.mq.sel, { kind: 'sock', bytes: m.bytes });
      }
    }, null, 0x400, 10, 20, { sp: 0xf0, maxUse: 36, maxUseAfter: 70, kind: 'net' });
    this.shrx = K.sem('shrx', 0);
    K.sem('tx_wait', 0); K.sem('e0', 0);
    const tshell = K.thread('tshell', function* () { yield* dev.shellEntry(); }, null, 0x1000, 20, 10, { sp: 0x174, maxUse: 10, maxUseAfter: 11, kind: 'sys' });
    const phy = K.thread('phy', function* () {
      yield K.delay(dev.opts.linkUpMs);
      while (true) {
        const up = dev.opts.cable;
        if (up !== dev.linkUp) { dev.linkUp = up; dev.emit('link', up); }
        yield K.delay(1000);
      }
    }, null, 0x400, 30, 2, { sp: 0xbc, maxUse: 22, kind: 'net' });
    this.e0 = K.device('e0', 'Network Interface', 0);
    for (const t of [main, idle, erx, etx, tcpip, tshell, phy]) K.startup(t);
    this.print(`\n \\ | /\n- RT -     Thread Operating System\n / | \\     3.1.2 build ${BUILD_DATE}\n 2006 - 2019 Copyright by rt-thread team\n`);
    this.print('lwIP-2.0.2 initialized!\n');
    this.print('[I/SAL_SOC] Socket Abstraction Layer initialize success.\n');
    this.print('msh />');
    this.emit('boot', this);
  }

  // rt_kprintf → 序列埠 1（主控台）
  print(s) { this.out += s; if (this.out.length > 60000) this.out = this.out.slice(-40000); this.emit('uart1', s); }
  log(level, tag, msg) {
    const col = level === 'I' ? C.G : level === 'E' ? C.R : level === 'W' ? C.Y : '';
    this.print(`${col}[${level}/${tag}] ${msg}${col ? C.N : ''}\n`);
  }

  // ───────── main 執行緒 ─────────
  *mainEntry() {
    const K = this.k, dev = this;
    this.pins.write('PG7', 0);                           // beep_init + beep_close
    for (const p of ['PD0', 'PD1', 'PD14', 'PD15']) this.pins.write(p, 0);   // uln2003_init
    this.uart3Init();
    const oi = K.thread('onenet_init', function* () { yield* dev.onenetInit(); }, null, 2048, 15, 10, { sp: 0x120, maxUse: 25 });
    K.startup(oi);
    if (this.opts.autoUpload) {
      const up = K.thread('onenet_send', function* () { yield* dev.dhtUploadEntry(); }, null, 2048, 1, 5, { sp: 0x138, maxUse: 40 });
      K.startup(up);
    }
    while (true) {
      this.pins.write('PF9', 1);                         // LED0 低電位亮：寫 1 = 熄
      yield K.delay(500);
      this.pins.write('PF9', 0);
      yield K.delay(500);
    }
  }

  // ───────── 433MHz：UART3 中斷 → 號誌 → 解析執行緒 ─────────
  uart3Init() {
    const K = this.k, dev = this;
    this.uart3dev.ref++;
    this.rxSem = K.sem('rx_sem', 0);
    this.uart3.onRx = () => K.release(dev.rxSem);       // 接收回呼：收到資料就釋放號誌
    const t = K.thread('serial', function* () { yield* dev.dataParsing(); }, null, 0x400, 25, 10, { sp: 0xbc, maxUse: 18, maxUseAfter: 80 });
    K.startup(t);
  }
  *getChar() {
    while (true) {
      const c = this.uart3.read();
      if (c !== null) return c;
      this.k.semReset(this.rxSem);
      yield this.k.take(this.rxSem, FOREVER);
    }
  }
  *dataParsing() {
    const self = this.k.findThread('serial');
    while (true) {
      const buf = [];
      while (buf.length < 6) buf.push(yield* this.getChar());
      this.emit('frame', buf);
      for (const [key, msg] of [['gate', 'door opened!'], ['smoke', 'smoke detected!'], ['infrared', 'someone is moving!']]) {
        if (RF_CODES[key].every((b, i) => b === buf[i])) {
          if (self && self.maxUseAfter) self.maxUse = self.maxUseAfter;
          this.print(`[433MHz] ${key}: ${msg}\n`);
          this.pins.write('PG7', 1);                      // 蜂鳴器響
          this.emit('alarm', key);
          this.uploadSensor(key);
        }
      }
    }
  }
  uploadSensor(key) {
    if (this.flag !== 1) return;
    const v = ++this.counters[key];
    if (this.publishDigit(key, v) < 0) { this.log('E', 'onenet.task', 'upload has an error,stop uploading'); return; }
    this.log('D', 'onenet.task', `buffer :{"${key}":${v}}`);
  }

  // ───────── 第 10 章：DHT11 上傳任務（優先權 1，每輪 讀取 → 濕度 → 0.5 秒 → 溫度 → 5 秒）─────────
  *dhtUploadEntry() {
    const K = this.k;
    while (!this.mq.connected) yield K.delay(100);       // 整合版：等 MQTT 真的連上（書上是自己呼叫 onenet_mqtt_init）
    yield K.delay(2000);
    while (true) {
      const r = yield* this.dhtRead();
      if (this.publishDigit('humidity', r.humidity) < 0) { this.log('E', 'onenet.sample', 'upload has an error,stop uploading'); return; }
      this.log('D', 'onenet.sample', `buffer :{"humidity":${r.humidity}}`);
      yield K.delay(500);
      if (this.publishDigit('temperature', r.temperature) < 0) { this.log('E', 'onenet.sample', 'upload has an error,stop uploading'); return; }
      this.log('D', 'onenet.sample', `buffer :{"temperature":${r.temperature}}`);
      yield K.delay(5000);
    }
  }
  // 讀一次 DHT11：拉低 19ms（忙等待）＋約 4ms 的 40 位元回應；整段佔住 CPU
  *dhtRead(critical = false) {
    const r = this.dht.read(19000);
    this.pins.write('PG1', 0);
    yield this.k.busy(19, critical);
    this.pins.write('PG1', 1);
    yield this.k.busy(Math.ceil((r.totalUs - 19000) / 1000), critical);
    this.emit('dht', r);
    return r;
  }

  // ───────── OneNET（MQTT）─────────
  *onenetInit() {
    const K = this.k;
    yield K.delay(2000);
    while (true) {
      const ret = yield* this.onenetMqttInit();
      if (ret === 0) break;
      yield K.delay(2000);
    }
    this.flag = 1;
    this.emit('flag', 1);
  }
  *onenetMqttInit() {
    const K = this.k, dev = this;
    if (this.mq.started) return 0;
    this.mq.started = true;
    this.pmtx = K.mutex('pmtx0');
    K.malloc(2 * 2048 + 600);
    const t = K.thread('mqtt0', function* () { yield* dev.pahoThread(); }, null, 0x1000, 10, 2, { sp: 0x1ac, maxUse: 29, maxUseAfter: 30 });
    K.startup(t);
    yield { op: 'yield' };                               // 優先權較高的 mqtt0 立刻搶先執行（同實機的輸出順序）
    this.log('I', 'onenet.mqtt', 'RT-Thread OneNET package(V1.0.0) initialize success.');
    return 0;
  }
  netSend(bytes) { this.k.send(this.mbox0, { kind: 'tx', bytes }); }
  wireOut(bytes) {
    const rec = { t: this.k.tick, dir: 'up', type: MQTT.name(bytes), bytes };
    this.wire.push(rec); if (this.wire.length > 200) this.wire.shift();
    this.emit('wire', rec);
    if (this.cloud && this.linkUp) { const k = this.k; k.irq(2, () => this.cloud.receive(bytes, this)); }
  }
  // 雲端送下來的封包 → 乙太網路接收中斷 → erx
  netReceive(bytes) {
    if (!this.linkUp) return;
    const rec = { t: this.k.tick, dir: 'down', type: MQTT.name(bytes), bytes };
    this.wire.push(rec); if (this.wire.length > 200) this.wire.shift();
    this.emit('wire', rec);
    this.k.irq(1, () => this.k.send(this.erxmb, bytes));
  }
  *pahoThread() {
    const K = this.k, mq = this.mq;
    if (!this.pipeDev) { this.pipeDev = K.device('MQTT0', 'Pipe', 2); K.mutex('MQTT0'); }
    while (true) {
      this.log('D', 'onenet.mqtt', 'Enter mqtt_connect_callback!');
      this.log('D', 'mqtt', `ipv4 address port: ${IDS.port}`);
      this.log('D', 'mqtt', `HOST = '${IDS.host}'`);
      mq.sockN++;
      const sel = mq.sel = { name: 'select', size: 64, items: [], queue: [] };   // select() 的等待佇列（實機不會出現在 list_* 裡）
      const sockMb = K.mailbox('mbox' + mq.sockN, 10);                          // lwIP socket 的接收信箱
      let ok = false;
      if (this.linkUp && this.cloud) {
        this.netSend(MQTT.connect(IDS.dev, IDS.pro, IDS.auth, 30));
        const deadline = K.tick + 5000;
        while (K.tick < deadline) {
          const m = yield K.recv(sel, deadline - K.tick);
          if (m === ETIMEOUT) break;
          if (m.kind === 'sock' && (m.bytes[0] >> 4) === 2) { ok = m.bytes[3] === 0; break; }
        }
      } else {
        this.log('E', 'mqtt', 'connect err!');
        this.log('E', 'mqtt', 'Net connect error(-2).');
      }
      if (ok) {
        if (!this.sockSem) this.sockSem = K.sem('sem' + (mq.sockN + 1), 0);
        this.log('I', 'mqtt', 'MQTT server connect success.');
        this.log('D', 'onenet.mqtt', 'Enter mqtt_online_callback!');
        mq.connected = true; mq.tickPing = K.tick; this.emit('mqtt', true);
        const tc = K.findThread('tcpip'); if (tc && tc.maxUseAfter) tc.maxUse = tc.maxUseAfter;
        while (true) {
          const el = Math.floor((K.tick - mq.tickPing) / 1000);
          let m = ETIMEOUT;
          if (el <= 25) {
            const tmo = (20 - el) * 1000;
            if (tmo > 0) m = yield K.recv(sel, tmo);
          }
          if (m === ETIMEOUT) {                         // select 逾時 → 送 PINGREQ
            if (!this.linkUp) break;
            this.netSend(MQTT.pingreq()); mq.tickPing = K.tick; continue;
          }
          if (m.kind === 'pipe') { this.netSend(MQTT.publish(m.topic, m.payload, 1, 0)); continue; }
          if (m.kind === 'sock') {
            const b = m.bytes, typ = b[0] >> 4;
            if (typ === 3) { this.mqttCallback(b); const me = K.findThread('mqtt0'); if (me && me.maxUseAfter) me.maxUse = me.maxUseAfter; }
            if (typ === 3 && this._pendingCmd) { yield* this._pendingCmd; this._pendingCmd = null; }
          }
          if (m.kind === 'drop') break;
        }
        mq.connected = false; this.emit('mqtt', false);
      }
      // 連線失敗或中斷
      const i = K.mailboxes.indexOf(sockMb); if (i >= 0) K.mailboxes.splice(i, 1);
      mq.sel = null;
      this.log('D', 'onenet.mqtt', 'Enter mqtt_offline_callback!');
      yield K.delay(5000);
      this.log('D', 'mqtt', 'restart!');
    }
  }
  // 上傳一個數值：paho 的 publish 只是把訊息寫進管線（pipe），由 mqtt0 執行緒送出
  publishDigit(name, v) {
    if (!this.mq.connected) return -1;
    this.k.send(this.mq.sel, { kind: 'pipe', topic: '$dp', payload: MQTT.dpType3({ [name]: v }) });
    return 0;
  }
  // 收到 $creq 命令（在 mqtt0 執行緒裡執行）
  mqttCallback(b) {
    const p = MQTT.parsePublish(b);
    const rb = this.mq.readbuf;
    rb.set(b.slice(0, Math.min(b.length, rb.length)));
    let text;
    if (this.opts.fixNul) text = textDecoder.decode(p.payload);
    else {                                               // 書上原版：payload 後面沒有結尾 0，會讀到上一則的殘留
      let e = p.payloadOffset; while (e < rb.length && rb[e] !== 0) e++;
      text = textDecoder.decode(rb.slice(p.payloadOffset, e));
    }
    this.log('D', 'onenet.mqtt', `topic ${p.topic} receive a message`);
    this.log('D', 'onenet.mqtt', `message length is ${p.payload.length}`);
    this.print(`recv msg is ${text}\r\n`);
    this.emit('cmd', { topic: p.topic, text, len: p.payload.length });
    if (text === 'forward') this._pendingCmd = this.uln2003(true);
    if (text === 'backward') this._pendingCmd = this.uln2003(false);
    if (text === 'beepopen') this.pins.write('PG7', 1);
    if (text === 'beepclose') this.pins.write('PG7', 0);
  }
  // 步進馬達一個循環：4 拍，每拍 10ms（在呼叫者的執行緒裡 rt_thread_mdelay）
  *uln2003(forward) {
    const seq = forward ? [0, 1, 2, 3] : [3, 2, 1, 0];
    const names = ['PD0', 'PD1', 'PD14', 'PD15'];
    for (const c of seq) {
      for (let i = 0; i < 4; i++) { this.pins.write(names[i], i === c); this.motor.setCoil(i, i === c); }
      yield this.k.delay(10);
    }
  }

  // ───────── 外部世界（給網頁的「模擬環境」用）─────────
  rf(key) { this.uart3.inject(RF_CODES[key]); this.emit('rf', key); }
  noise(bytes = [0xAA]) { this.uart3.inject(bytes); }
  setClimate(t, h) { this.dht.set(t, h); }
  setCable(on) {
    this.opts.cable = on;
    if (!on && this.mq.sel) this.k.send(this.mq.sel, { kind: 'drop' });
  }
  // 主控台輸入一行（tshell 執行緒處理）
  input(line) { this.inputQ.push(line); this.k.release(this.shrx); }
  run(ms) { this.k.run(ms); }

  // ───────── msh ─────────
  *shellEntry() {
    const K = this.k;
    const me = () => K.findThread('tshell');
    while (true) {
      yield K.take(this.shrx, FOREVER);
      const line = this.inputQ.shift();
      if (line === undefined) continue;
      this.print(line + '\n');
      const argv = line.trim().split(/\s+/).filter(Boolean);
      if (argv.length) {
        const t = me(); if (t && t.maxUseAfter) t.maxUse = t.maxUseAfter;
        yield* this.exec(argv);
      }
      this.print('msh />');
    }
  }
  *exec(argv) {
    const cmd = SHELL[argv[0]];
    if (!cmd) { this.print(`${argv[0]}: command not found.\n`); return; }
    const r = cmd.fn.call(this, argv);
    if (r && typeof r.next === 'function') yield* r;
  }
}

// ───────── 指令表（說明文字同 RT-Thread / 書上韌體匯出的 msh 指令）─────────
const hex8 = n => '0x' + (n >>> 0).toString(16).padStart(8, '0');
const pad = (s, n) => (s + ' '.repeat(n)).slice(0, Math.max(n, s.length));
function maxlen(title, names) { let m = title.length; for (const n of names) m = Math.max(m, n.length); return m > 8 ? 8 : m; }
const NOT_IMPL = function (argv) { this.print(`（網頁模擬器沒有實作 ${argv[0]}；這個指令在實機上存在）\n`); };

export const SHELL = {};
const CMDS = {

  ping: { help: 'ping network host', fn: NOT_IMPL },
  onenet_mqtt_init: { help: 'OneNET cloud mqtt initializate', fn: function () { return this.onenetMqttInit(); } },
  beep_open: { help: 'buzzer on', fn: function () { this.pins.write('PG7', 1); } },
  beep_close: { help: 'buzzer off', fn: function () { this.pins.write('PG7', 0); } },
  uart3_433mhz_init: { help: 'start 433MHz receiver on uart3', fn: function () { this.uart3Init(); } },
  uln2003_forwards: { help: 'stepper motor forwards one cycle', fn: function () { return this.uln2003(true); } },
  uln2003_backwards: { help: 'stepper motor backwards one cycle', fn: function () { return this.uln2003(false); } },
  dht11_read: {
    help: 'read DHT11 once', fn: function* () {
      const r = yield* this.dhtRead(true);
      this.print(`Temperature:${r.temperature}   Humidity:${r.humidity}\n`);
    }
  },
  version: { help: 'show RT-Thread version information', fn: function () { this.print(`\n \\ | /\n- RT -     Thread Operating System\n / | \\     3.1.2 build ${BUILD_DATE}\n 2006 - 2019 Copyright by rt-thread team\n`); } },
  list_thread: { help: 'list thread', fn: function () { this.print(fmtThreads(this.k)); } },
  list_sem: {
    help: 'list semaphore in system', fn: function () {
      const L = this.k.sems, w = maxlen('semaphore', L.map(s => s.name));
      let o = `${pad('semaphore', w)} v   suspend thread\n${'-'.repeat(w)} --- --------------\n`;
      for (const s of L) o += `${pad(s.name, w)} ${String(s.value).padStart(3, '0')} ${s.queue.length}${s.queue.length ? ':' + s.queue.map(t => t.name).join('/') : ''}\n`;
      this.print(o);
    }
  },
  list_event: { help: 'list event in system', fn: function () { this.print(`event      set    suspend thread\n-----  ---------- --------------\n`); } },
  list_mutex: {
    help: 'list mutex in system', fn: function () {
      const L = this.k.mutexes, w = maxlen('mutex', L.map(s => s.name));
      let o = `${pad('mutex', w)}   owner  hold suspend thread\n${'-'.repeat(w)} -------- ---- --------------\n`;
      for (const m of L) o += `${pad(m.name, w)} ${pad(m.owner ? m.owner.name : '(NULL)', 8)} ${String(m.hold).padStart(4, '0')} ${m.queue.length}\n`;
      this.print(o);
    }
  },
  list_mailbox: {
    help: 'list mail box in system', fn: function () {
      const L = this.k.mailboxes, w = maxlen('mailbox', L.map(s => s.name));
      let o = `${pad('mailbox', w)} entry size suspend thread\n${'-'.repeat(w)} ----  ---- --------------\n`;
      for (const m of L) o += `${pad(m.name, w)} ${String(m.items.length).padStart(4, '0')}  ${String(m.size).padStart(4, '0')} ${m.queue.length}${m.queue.length ? ':' + m.queue.map(t => t.name).join('/') : ''}\n`;
      this.print(o);
    }
  },
  list_msgqueue: { help: 'list message queue in system', fn: function () { this.print(`msgqueue entry suspend thread\n-------- ----  --------------\n`); } },
  list_mempool: { help: 'list memory pool in system', fn: function () { this.print(`mempool block total free suspend thread\n------- ----  ----  ---- --------------\n`); } },
  list_timer: {
    help: 'list timer in system', fn: function () {
      const L = this.k.threads, w = maxlen('timer', L.map(t => t.name));
      let o = `${pad('timer', w)}  periodic   timeout       flag\n${'-'.repeat(w)} ---------- ---------- -----------\n`;
      for (const t of L) o += `${pad(t.name, w)} ${hex8(t.timer.init)} ${hex8(t.timer.timeout)} ${t.timer.active ? 'activated' : 'deactivated'}\n`;
      o += `current tick:${hex8(this.k.tick)}\n`;
      this.print(o);
    }
  },
  list_device: {
    help: 'list device in system', fn: function () {
      const L = this.k.devices, w = maxlen('device', L.map(s => s.name));
      let o = `${pad('device', w)}         type         ref count\n${'-'.repeat(w)} -------------------- ----------\n`;
      for (const d of L) o += `${pad(d.name, w)} ${pad(d.type, 20)} ${pad(String(d.ref), 8)}\n`;
      this.print(o);
    }
  },
  help: {
    help: 'RT-Thread shell help.', fn: function () {
      let o = 'RT-Thread shell commands:\n';
      for (const [k, v] of Object.entries(SHELL)) if (!v.hidden) o += `${pad(k, 16)} - ${v.help}\n`;
      this.print(o + '\n');
    }
  },
  ifconfig: {
    help: 'list the information of network interfaces', fn: function () {
      this.print(`network interface: e0 (Default)\nMTU: 1500\nMAC: 00 80 e1 00 00 00 \nFLAGS: UP ${this.linkUp ? 'LINK_UP' : 'LINK_DOWN'} ETHARP BROADCAST IGMP\nip address: 192.168.0.107\ngw address: 192.168.0.1\nnet mask  : 255.255.255.0\ndns server #0: 0.0.0.0\ndns server #1: 0.0.0.0\n`);
    }
  },
  dns: { help: 'list the information of dns', fn: function () { this.print('dns server #0: 0.0.0.0\ndns server #1: 0.0.0.0\n'); } },
  ps: { help: 'List threads in the system.', fn: function () { this.print(fmtThreads(this.k)); } },
  free: {
    help: 'Show the memory usage in the system.', fn: function () {
      const h = this.k.heap;
      this.print(`total memory: ${h.total}\nused memory : ${h.used}\nmaximum allocated memory: ${h.max}\n`);
    }
  },
  reboot: { help: 'Reboot System', fn: function () { this.emit('reboot-request'); } },

  onenet_upload_cycle: { help: 'send data to OneNET cloud cycle', fn: NOT_IMPL },
  onenet_mqtt_publish_digit: {
    help: 'send digit data to onenet cloud', fn: function (argv) {
      if (argv.length !== 3) { this.print('onenet_publish [datastream_id]  [value]  - mqtt pulish digit data to OneNET.\n'); return; }
      if (this.publishDigit(argv[1], Number(argv[2]) || 0) < 0) this.log('E', 'onenet.sample', 'upload digit data has an error!');
    }
  },
  onenet_mqtt_publish_string: { help: 'send string data to onenet cloud', fn: NOT_IMPL },
  onenet_set_cmd_rsp: { help: 'set cmd response function', fn: NOT_IMPL },
  list_fd: { help: 'list file descriptor', fn: NOT_IMPL },
  netstat: { help: 'list the information of TCP / IP', fn: NOT_IMPL },
  time: { help: 'Execute command with time.', fn: NOT_IMPL },
  echo: { help: 'echo string to file', fn: function (argv) { this.print(argv.slice(1).join(' ') + '\n'); } },
};
for (const n of ['ls', 'cp', 'mv', 'cat', 'rm', 'cd', 'pwd', 'mkdir', 'mkfs', 'df']) CMDS[n] = { help: '', fn: NOT_IMPL };
Object.assign(CMDS.ls, { help: 'List information about the FILEs.' }); Object.assign(CMDS.cp, { help: 'Copy SOURCE to DEST.' });
Object.assign(CMDS.mv, { help: 'Rename SOURCE to DEST.' }); Object.assign(CMDS.cat, { help: 'Concatenate FILE(s)' });
Object.assign(CMDS.rm, { help: 'Remove(unlink) the FILE(s).' }); Object.assign(CMDS.cd, { help: 'Change the shell working directory.' });
Object.assign(CMDS.pwd, { help: 'Print the name of the current working directory.' }); Object.assign(CMDS.mkdir, { help: 'Create the DIRECTORY.' });
Object.assign(CMDS.mkfs, { help: 'format disk with file system' }); Object.assign(CMDS.df, { help: 'disk free' });
// 與實機 help 相同的順序（第 11 章韌體）＋第 10 章的 dht11_read
for (const n of ['ping', 'onenet_upload_cycle', 'onenet_mqtt_publish_digit', 'onenet_mqtt_publish_string', 'onenet_set_cmd_rsp', 'onenet_mqtt_init',
  'beep_open', 'beep_close', 'uart3_433mhz_init', 'uln2003_forwards', 'uln2003_backwards', 'dht11_read', 'list_fd', 'version', 'list_thread', 'list_sem',
  'list_event', 'list_mutex', 'list_mailbox', 'list_msgqueue', 'list_mempool', 'list_timer', 'list_device', 'help', 'ls', 'cp', 'mv', 'cat', 'rm', 'cd',
  'pwd', 'mkdir', 'mkfs', 'df', 'echo', 'ifconfig', 'dns', 'netstat', 'ps', 'time', 'free', 'reboot']) SHELL[n] = CMDS[n];

export function fmtThreads(K) {
  const L = K.threads, w = maxlen('thread', L.map(t => t.name));
  let o = `${pad('thread', w)} pri  status      sp     stack size max used left tick  error\n${'-'.repeat(w)} ---  ------- ---------- ----------  ------  ---------- ---\n`;
  for (const t of L) {
    const st = t.state === 'ready' ? ' ready  ' : t.state === 'suspend' ? ' suspend' : t.state === 'init' ? ' init   ' : ' close  ';
    o += `${pad(t.name, w)} ${String(t.prio).padStart(3)} ${st} ${hex8(t.spUse)} ${hex8(t.stack)}    ${String(t.maxUse).padStart(2, '0')}%   ${hex8(t.left)} ${String(t.error).padStart(3, '0')}\n`;
  }
  return o;
}
