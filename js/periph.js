// 虛擬週邊與網路（自行撰寫）：DHT11、433MHz 接收模組、ULN2003＋28BYJ-48、腳位觀測、MQTT 編解碼、模擬雲端
// 時序依元件資料手冊與 Renode 虛擬週邊模型；MQTT 依 MQTT 3.1.1 規格，與 Renode 實測封包逐位元組比對過（見 validate.html）。

// ───────── 腳位（邏輯分析儀）─────────
export class Pins {
  constructor(k) {
    this.k = k;
    this.level = {};           // 名稱 → 0/1
    this.hist = {};            // 名稱 → [[tick, level], ...]
  }
  write(name, v) {
    v = v ? 1 : 0;
    if (this.level[name] === v) return;
    this.level[name] = v;
    const h = (this.hist[name] ||= []);
    h.push([this.k.tick, v]);
    if (h.length > 400) h.splice(0, h.length - 400);
    this.k.emit('pin', { name, v });
  }
  read(name) { return this.level[name] || 0; }
}

// ───────── DHT11 溫濕度感測器（單線協定）─────────
// 主機拉低 ≥18ms → DHT11 等 20~40µs → 回應低 80µs、高 80µs → 40 位元（每位元低 50µs ＋ 高 27µs=0 / 70µs=1）
export class DHT11 {
  constructor() { this.temperature = 27; this.humidity = 56; this.reads = 0; this.last = null; }
  set(t, h) {
    if (t !== undefined && t !== null) this.temperature = Math.max(0, Math.min(50, Math.round(t)));
    if (h !== undefined && h !== null) this.humidity = Math.max(20, Math.min(90, Math.round(h)));
  }
  frame() {
    const hi = this.humidity, ti = this.temperature;
    return [hi, 0, ti, 0, (hi + ti) & 0xff];
  }
  // 產生一次讀取的完整波形（µs），給邏輯分析儀/開發者模式畫圖
  read(startLowUs = 19000) {
    const f = this.frame();
    const edges = [];          // [µs, level]
    let t = 0;
    edges.push([0, 0]);                          // 主機拉低
    t += startLowUs; edges.push([t, 1]);         // 主機放開（上拉）
    t += 30; edges.push([t, 0]);                 // DHT11 回應：低 80µs
    t += 80; edges.push([t, 1]);                 // 高 80µs
    t += 80;
    const bits = [];
    for (let i = 0; i < 40; i++) {
      const one = (f[i >> 3] >> (7 - (i & 7))) & 1;
      bits.push(one);
      edges.push([t, 0]); t += 50;
      edges.push([t, 1]); t += one ? 70 : 27;
    }
    edges.push([t, 0]); t += 50; edges.push([t, 1]);
    this.reads++;
    this.last = { frame: f, bits, edges, totalUs: t, temperature: this.temperature, humidity: this.humidity };
    return this.last;
  }
}

// ───────── 433MHz 無線接收模組 → UART3（9600 8N1）─────────
// 模組把無線訊號解碼成 6 個位元組：FD、位址 2 位元組、鍵值、震盪參數、DF
export const RF_CODES = {
  gate:     [0xFD, 0xB0, 0x43, 0x12, 0x63, 0xDF],
  smoke:    [0xFD, 0x8F, 0x57, 0x12, 0x63, 0xDF],
  infrared: [0xFD, 0x6A, 0x1B, 0x12, 0x63, 0xDF],
  unknown:  [0xFD, 0x21, 0x9C, 0x08, 0x5A, 0xDF],   // 不在名單上的遙控器（例如鄰居家的）
};
export class UART {
  constructor(k, name, baud) { this.k = k; this.name = name; this.baud = baud; this.rx = []; this.onRx = null; this.log = []; }
  byteMs() { return 10 * 1000 / this.baud; }            // 起始位元＋8 資料位元＋停止位元
  // 從外部送進來（模組 TXD → MCU RX），每個位元組一個接收中斷
  inject(bytes) {
    const per = this.byteMs();
    bytes.forEach((b, i) => {
      this.k.irq(Math.ceil((i + 1) * per), () => {
        this.rx.push(b);
        if (this.rx.length > 128) this.rx.shift();
        this.log.push([this.k.tick, b]);
        if (this.log.length > 300) this.log.shift();
        this.k.emit('uart3', b);
        if (this.onRx) this.onRx(1);
      });
    });
  }
  read() { return this.rx.length ? this.rx.shift() : null; }
}

// ───────── ULN2003 ＋ 28BYJ-48 步進馬達 ─────────
// 8 個半步位置（線圈 1~4：1000=0、1100=1、0100=2、0110=3、0010=4、0011=5、0001=6、1001=7）
// 轉子跟著通電的線圈走；正轉剛結束時停在線圈 4，立刻反轉的第一拍原地不動（Renode 實測同樣現象）
const POS = { 8: 0, 12: 1, 4: 2, 6: 3, 2: 4, 3: 5, 1: 6, 9: 7 };
export class Stepper {
  constructor(k, stepsPerRev = 2048) {
    this.k = k; this.coils = [0, 0, 0, 0]; this.lastIdx = 6; this.half = 0; this.logged = 0;
    this.fwd = 0; this.back = 0; this.stepsPerRev = stepsPerRev; this.lastMove = 0;
  }
  get steps() { return this.half / 2; }
  get rotorDeg() { return this.steps * 90; }                       // 書上簡化模型：一步 90°
  get shaftDeg() { return this.steps * 360 / this.stepsPerRev; }   // 28BYJ-48 輸出軸（64:1 減速）
  setCoil(i, v) {
    v = v ? 1 : 0;
    if (this.coils[i] === v) return;
    this.coils[i] = v;
    const m = (this.coils[0] << 3) | (this.coils[1] << 2) | (this.coils[2] << 1) | this.coils[3];
    const idx = POS[m];
    if (idx === undefined) return;
    if (this.lastIdx >= 0) {
      const d = ((idx - this.lastIdx) % 8 + 8) % 8;
      if (d === 1 || d === 2) this.half += d;
      else if (d === 6 || d === 7) this.half -= 8 - d;
      if (this.half % 2 === 0 && this.half !== this.logged) {
        if (this.half > this.logged) this.fwd++; else this.back++;
        this.logged = this.half; this.lastMove = this.k.tick;
        this.k.emit('motor', this);
      }
    }
    this.lastIdx = idx;
  }
}

// ───────── MQTT 3.1.1 編解碼（只做這個裝置用到的）─────────
const te = new TextEncoder(), td = new TextDecoder();
function remLen(n) { const o = []; do { let b = n % 128; n = Math.floor(n / 128); if (n > 0) b |= 128; o.push(b); } while (n > 0); return o; }
function str(s) { const b = [...te.encode(s)]; return [b.length >> 8, b.length & 255, ...b]; }
function pkt(h, body) { return Uint8Array.from([h, ...remLen(body.length), ...body]); }
export const MQTT = {
  connect(clientId, user, pass, keepAlive = 30) {
    return pkt(0x10, [...str('MQTT'), 4, 0xC2, keepAlive >> 8, keepAlive & 255, ...str(clientId), ...str(user), ...str(pass)]);
  },
  connack() { return Uint8Array.from([0x20, 2, 0, 0]); },
  // OneNET 舊版協定的 $dp 資料點：type 3 = {"名稱":值}；本韌體用的 paho 套件以 QoS1、封包編號 0 送出（實測）
  dpType3(obj) { const j = te.encode(JSON.stringify(obj)); return [3, j.length >> 8, j.length & 255, ...j]; },
  publish(topic, payload, qos = 0, id = 0) {
    const p = typeof payload === 'string' ? [...te.encode(payload)] : [...payload];
    return pkt(0x30 | (qos << 1), [...str(topic), ...(qos ? [id >> 8, id & 255] : []), ...p]);
  },
  puback(id = 0) { return Uint8Array.from([0x40, 2, id >> 8, id & 255]); },
  pingreq() { return Uint8Array.from([0xC0, 0]); },
  pingresp() { return Uint8Array.from([0xD0, 0]); },
  name(b) { return ({ 1: 'CONNECT', 2: 'CONNACK', 3: 'PUBLISH', 4: 'PUBACK', 12: 'PINGREQ', 13: 'PINGRESP' })[b[0] >> 4] || '?'; },
  parsePublish(b) {
    let i = 1, mult = 1, n = 0;
    while (true) { n += (b[i] & 127) * mult; mult *= 128; if (!(b[i++] & 128)) break; }
    const qos = (b[0] >> 1) & 3;
    const tl = (b[i] << 8) | b[i + 1]; i += 2;
    const topic = td.decode(b.slice(i, i + tl)); i += tl;
    if (qos) i += 2;
    return { topic, payload: b.slice(i), payloadOffset: i };
  },
  hex(b) { return [...b].map(x => x.toString(16).padStart(2, '0')).join(' '); },
};

export function uuid() {
  const r = crypto.getRandomValues(new Uint8Array(16));
  r[6] = (r[6] & 15) | 64; r[8] = (r[8] & 63) | 128;
  const h = [...r].map(x => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
export { td as textDecoder, te as textEncoder };
