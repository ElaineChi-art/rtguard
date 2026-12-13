// 模擬雲端（在你的瀏覽器裡執行）：扮演 OneNET 式的 MQTT 平台
// 收裝置的 CONNECT / $dp 資料點 / PINGREQ，回 CONNACK / PUBACK / PINGRESP；手機 App 下命令時送 $creq/<uuid>
// 真實的 OneNET 需要中國大陸手機號碼註冊，這裡不連任何外部服務，資料只存在本機瀏覽器（localStorage）。
import { MQTT, uuid, textDecoder } from './periph.js';
import { IDS } from './firmware.js';

export class Cloud {
  constructor(opts = {}) {
    this.key = opts.storageKey || null;
    this.now = opts.now || (() => Date.now());
    this.streams = {};        // id → [[時間ms, 值], ...]
    this.cmds = [];           // 下發命令紀錄
    this.feed = [];           // 事件紀錄（給 App 的動態）
    this.listeners = {};
    this.online = false; this.lastSeen = 0; this.dev = null;
    this.load();
  }
  on(ev, fn) { (this.listeners[ev] ||= []).push(fn); }
  emit(ev, d) { (this.listeners[ev] || []).forEach(f => f(d)); }
  load() {
    if (!this.key || typeof localStorage === 'undefined') return;
    try {
      const j = JSON.parse(localStorage.getItem(this.key) || 'null');
      if (j) { this.streams = j.streams || {}; this.cmds = j.cmds || []; this.feed = j.feed || []; }
    } catch (e) { /* 損壞就重來 */ }
  }
  save() {
    if (!this.key || typeof localStorage === 'undefined') return;
    clearTimeout(this._t);
    this._t = setTimeout(() => {
      try { localStorage.setItem(this.key, JSON.stringify({ streams: this.streams, cmds: this.cmds.slice(-100), feed: this.feed.slice(-300) })); } catch (e) { }
    }, 400);
  }
  clear() { this.streams = {}; this.cmds = []; this.feed = []; this.save(); this.emit('change'); }
  addFeed(kind, text, extra = {}) {
    const f = Object.assign({ t: this.now(), kind, text }, extra);
    this.feed.push(f); if (this.feed.length > 300) this.feed.shift();
    this.emit('feed', f); this.save();
  }
  last(id) { const s = this.streams[id]; return s && s.length ? s[s.length - 1] : null; }

  reply(bytes, delay = 3) {
    const d = this.dev; if (!d) return;
    d.k.irq(delay, () => d.netReceive(bytes));
  }
  // 從裝置收到一個 MQTT 封包
  receive(b, dev) {
    this.dev = dev; this.lastSeen = this.now();
    const typ = b[0] >> 4;
    if (typ === 1) {
      const ok = textDecoder.decode(b).includes(IDS.auth);
      this.reply(Uint8Array.from([0x20, 2, 0, ok ? 0 : 5]));
      if (ok && !this.online) { this.online = true; this.emit('online', true); this.addFeed('online', '裝置已連上雲端'); }
      return;
    }
    if (typ === 12) { this.reply(MQTT.pingresp()); this.emit('ping'); return; }
    if (typ === 3) {
      const p = MQTT.parsePublish(b);
      if ((b[0] >> 1) & 3) this.reply(MQTT.puback(0));
      if (p.topic === '$dp' && p.payload[0] === 3) {
        const n = (p.payload[1] << 8) | p.payload[2];
        const obj = JSON.parse(textDecoder.decode(p.payload.slice(3, 3 + n)));
        const t = this.now();
        for (const [k, v] of Object.entries(obj)) {
          const s = (this.streams[k] ||= []);
          s.push([t, v]); if (s.length > 3000) s.splice(0, s.length - 3000);
          this.emit('point', { id: k, t, v });
        }
        this.save();
      }
    }
  }
  // 手機 App → 雲端 → 裝置
  sendCmd(text, from = 'app') {
    const rec = { t: this.now(), id: uuid(), text, from, status: '已送出' };
    const d = this.dev;
    if (!this.online || !d || !d.mq.connected || !d.linkUp) rec.status = '裝置離線，未送出';
    else d.netReceive(MQTT.publish('$creq/' + rec.id, text, 0));
    this.cmds.push(rec); if (this.cmds.length > 100) this.cmds.shift();
    this.emit('cmd', rec); this.save();
    return rec;
  }
  // 超過 1.5 倍 keepalive（45 秒）沒有任何封包 → 判定離線
  checkOnline() {
    if (this.online && this.now() - this.lastSeen > 45000) { this.online = false; this.emit('online', false); this.addFeed('offline', '裝置離線（45 秒沒有回報）'); }
  }
}
