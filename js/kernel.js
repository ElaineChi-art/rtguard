// 迷你即時作業系統核心（模擬 RT-Thread 3.1.2 的排程行為）
// 本檔為自行撰寫的模擬程式，不含 RT-Thread 原始碼；行為依 RT-Thread 公開文件（Apache-2.0）
// 與 Renode 虛擬 STM32F407 上真韌體的實測軌跡校準。
// 1 tick = 1 ms（RT_TICK_PER_SECOND = 1000）。執行緒用 JS generator 表示：
//   yield K.delay(ms)        → rt_thread_mdelay
//   yield K.take(sem, tmo)   → rt_sem_take（回傳 0 或 -2 逾時）
//   yield K.recv(mb, tmo)    → rt_mb_recv（回傳收到的值）
//   yield K.busy(ms, crit)   → 忙等待（佔用 CPU，例如 DHT11 讀取的 rt_hw_us_delay）
//   return                    → 執行緒結束（動態執行緒被刪除）

export const FOREVER = -1;
export const ETIMEOUT = -2;

const STAT = { INIT: 'init', READY: 'ready', SUSPEND: 'suspend', CLOSE: 'close' };

export class Kernel {
  constructor(opts = {}) {
    this.tick = 0;
    this.threads = [];          // RT-Thread 的物件串列：新物件插在前面（list_thread 由新到舊）
    this.sems = []; this.mutexes = []; this.mailboxes = []; this.events = []; this.devices = [];
    this.irqs = [];             // 外部事件（中斷）佇列 {at, fn}
    this.seq = 0;
    this.switches = 0;
    this.listeners = {};
    this.current = null;
    this.idle = null;
    this.ganttLen = opts.ganttLen || 6000;
    this.gantt = new Int16Array(this.ganttLen).fill(-1);   // 每個 tick 是哪條執行緒在用 CPU
    this.threadIndex = [];      // gantt 用的執行緒編號表
    this.heap = { total: opts.heapTotal || 82172, used: 0, max: 0 };
  }

  on(ev, fn) { (this.listeners[ev] ||= []).push(fn); return () => this.off(ev, fn); }
  off(ev, fn) { const a = this.listeners[ev]; if (a) { const i = a.indexOf(fn); if (i >= 0) a.splice(i, 1); } }
  emit(ev, data) { const a = this.listeners[ev]; if (a) for (const f of a.slice()) f(data, this); }

  // ── 記憶體（rt_malloc 的簡化帳本）──
  malloc(n) { this.heap.used += n; this.heap.max = Math.max(this.heap.max, this.heap.used); }
  free(n) { this.heap.used = Math.max(0, this.heap.used - n); }

  // ── 物件 ──
  thread(name, entry, param, stack, prio, slice, extra = {}) {
    const t = {
      name: name.slice(0, 8), entry, param, stack, prio, slice, left: slice,
      state: STAT.INIT, gen: null, wake: null, waitOn: null, resume: undefined,
      busy: 0, critical: false, cpu: 0, readySeq: 0, error: 0,
      timer: { init: 0, timeout: 0, active: false },
      spUse: extra.sp || 0x100, maxUse: extra.maxUse || 20, maxUseAfter: extra.maxUseAfter,
      dynamic: extra.dynamic !== false, id: this.threadIndex.length, kind: extra.kind || 'app',
    };
    this.threadIndex.push(t);
    this.threads.unshift(t);
    if (t.dynamic) this.malloc(stack + 0x80);
    return t;
  }
  startup(t) {
    t.gen = t.entry(t.param, t);
    this._ready(t);
    this.emit('thread', t);
    return t;
  }
  sem(name, value = 0) { const s = { name, value, queue: [] }; this.sems.unshift(s); return s; }
  mutex(name) { const m = { name, owner: null, hold: 0, queue: [] }; this.mutexes.unshift(m); return m; }
  mailbox(name, size) { const m = { name, size, items: [], queue: [] }; this.mailboxes.unshift(m); return m; }
  device(name, type, ref = 0) { const d = { name, type, ref }; this.devices.unshift(d); return d; }

  // ── 系統呼叫（給 generator yield 用）──
  delay(ms) { return { op: 'delay', ticks: Math.max(1, Math.round(ms)) }; }
  take(sem, timeout = FOREVER) { return { op: 'take', sem, timeout }; }
  recv(mb, timeout = FOREVER) { return { op: 'recv', mb, timeout }; }
  busy(ms, critical = false) { return { op: 'busy', ticks: Math.max(0, ms), critical }; }

  // ── 不會阻塞的 API（可以在中斷或執行緒內直接呼叫）──
  release(sem) {
    const t = sem.queue.shift();
    if (t) { this._unwait(t, 0); } else sem.value++;
  }
  semReset(sem) { sem.value = 0; }
  send(mb, value) {
    if (mb.items.length >= mb.size) return -1;
    const t = mb.queue.shift();
    if (t) this._unwait(t, value); else mb.items.push(value);
    return 0;
  }
  // 安排外部事件（中斷），delayMs 之後在 tick 開頭執行
  irq(delayMs, fn, tag) { this.irqs.push({ at: this.tick + Math.max(0, Math.round(delayMs)), fn, tag }); this.irqs.sort((a, b) => a.at - b.at); }

  _ready(t) { t.state = STAT.READY; t.readySeq = ++this.seq; }
  _suspend(t, obj, timeout) {
    t.state = STAT.SUSPEND; t.waitOn = obj;
    if (timeout !== FOREVER && timeout !== undefined) {
      t.wake = this.tick + timeout; t.timer.init = timeout; t.timer.timeout = t.wake; t.timer.active = true;
    } else t.wake = null;
  }
  _unwait(t, value) {
    if (t.waitOn) { const q = t.waitOn.queue; const i = q.indexOf(t); if (i >= 0) q.splice(i, 1); }
    t.waitOn = null; t.wake = null; t.timer.active = false; t.resume = value; this._ready(t);
  }

  _pick() {
    let best = null;
    for (const t of this.threads) {
      if (t.state !== STAT.READY || t === this.idle) continue;
      if (!best || t.prio < best.prio || (t.prio === best.prio && t.readySeq < best.readySeq)) best = t;
    }
    if (this.current && this.current.critical && this.current.state === STAT.READY) return this.current;
    return best;
  }

  // 讓 generator 往前跑，直到它阻塞或開始忙等待
  _advance(t) {
    for (let guard = 0; guard < 500; guard++) {
      let r;
      try { r = t.gen.next(t.resume); } catch (e) { console.error('thread', t.name, e); r = { done: true }; t.error = 1; }
      t.resume = undefined;
      if (r.done) { this._exit(t); return; }
      const c = r.value;
      if (!c) continue;
      switch (c.op) {
        case 'delay':
          t.state = STAT.SUSPEND; t.wake = this.tick + c.ticks;
          t.timer.init = c.ticks; t.timer.timeout = t.wake; t.timer.active = true;
          return;
        case 'take':
          if (c.sem.value > 0) { c.sem.value--; t.resume = 0; continue; }
          if (c.timeout === 0) { t.resume = ETIMEOUT; continue; }
          c.sem.queue.push(t); this._suspend(t, c.sem, c.timeout); return;
        case 'recv':
          if (c.mb.items.length) { t.resume = c.mb.items.shift(); continue; }
          if (c.timeout === 0) { t.resume = ETIMEOUT; continue; }
          c.mb.queue.push(t); this._suspend(t, c.mb, c.timeout); return;
        case 'busy':
          if (c.ticks <= 0) continue;
          t.busy = c.ticks; t.critical = !!c.critical; return;
        case 'yield':
          this._ready(t); return;
      }
    }
  }
  _exit(t) {
    t.state = STAT.CLOSE;
    const i = this.threads.indexOf(t);
    if (i >= 0) this.threads.splice(i, 1);
    if (t.dynamic) this.free(t.stack + 0x80);
    this.emit('thread', t);
  }

  // 跑一個 tick（1 ms）
  step() {
    this.tick++;
    // 1) 計時器：rt_thread_mdelay / 逾時 到期
    for (const t of this.threads) {
      if (t.wake !== null && t.wake <= this.tick && t.state === STAT.SUSPEND) {
        const timedOut = !!t.waitOn;
        if (t.waitOn) { const q = t.waitOn.queue; const i = q.indexOf(t); if (i >= 0) q.splice(i, 1); t.waitOn = null; }
        t.wake = null; t.timer.active = false; t.resume = timedOut ? ETIMEOUT : undefined; this._ready(t);
      }
    }
    // 2) 外部事件（中斷服務常式）
    while (this.irqs.length && this.irqs[0].at <= this.tick) { const q = this.irqs.shift(); q.fn(this); }
    // 3) 排程：同一個 tick 內，執行緒都阻塞了就換下一條；遇到忙等待就把這個 tick 記給它
    let busyT = null, active = null;
    for (let guard = 0; guard < 64; guard++) {
      const t = this._pick();
      if (!t) break;
      if (this.current !== t) { this.switches++; this.current = t; }
      if (t.busy > 0) {
        t.busy--; t.cpu++; busyT = t;
        if (t.busy === 0) t.critical = false;
        if (--t.left <= 0) { t.left = t.slice; if (!t.critical) t.readySeq = ++this.seq; }   // 時間片用完：同優先權輪流
        break;
      }
      this._advance(t);
      active = t; t.cpu += 0.02;            // 不忙等待的程式碼只佔很短的 CPU 時間（估計值）
    }
    if (!busyT && this.idle) { this.idle.cpu++; if (--this.idle.left <= 0) this.idle.left = this.idle.slice; this.current = this.idle; }
    const who = busyT || active || this.idle;
    this.gantt[this.tick % this.ganttLen] = who ? who.id : -1;
  }

  run(ms) { for (let i = 0; i < ms; i++) this.step(); }

  findThread(name) { return this.threads.find(t => t.name === name); }
  ms() { return this.tick; }
}
