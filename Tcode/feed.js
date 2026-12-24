// Reads the data that feeds the Quotex chart (its WebSocket frames) and turns it into candles.
// Pure parsing and storage, no Electron code, so it can be tested with plain Node.
const PERIODS = [60, 300, 900];
const ASSET = /^[A-Z]{6}(_otc)?$/i;          // currency pairs: EURUSD, EURUSD_otc
const KEEP = 600;                            // candles kept per pair and timeframe

const store = new Map();                     // asset -> { 60: Map, 300: Map, 900: Map, last }
const payouts = new Map();                   // asset -> { v, open, t }
const events = {};                           // event name -> { n, sample }  (for the feed log)
const pendingBinary = new Map();             // socket id -> event name announced before a binary frame
let serverOffset = 0, lastTickAt = 0, frames = 0, subscribed = null;

const canon = (a) => String(a).slice(0, 6).toUpperCase() + (/_otc$/i.test(a) ? '_otc' : '');
const isNum = (x) => x !== null && x !== '' && Number.isFinite(+x);
const isEpoch = (x) => isNum(x) && +x > 1e9 && +x < 1e13;
const toSec = (t) => (+t > 1e11 ? +t / 1000 : +t);

function slot(asset) {
  let s = store.get(asset);
  if (!s) { s = { 60: new Map(), 300: new Map(), 900: new Map(), last: 0 }; store.set(asset, s); }
  return s;
}
// Merge a price span (open time ot .. close time ct, seconds) into one candle.
function merge(map, p, ot, o, h, l, c, ct) {
  const t = Math.floor(ot / p) * p, cur = map.get(t);
  if (!cur) { map.set(t, { t, o, h, l, c, ot, ct }); return; }
  cur.h = Math.max(cur.h, h); cur.l = Math.min(cur.l, l);
  if (ot <= cur.ot) { cur.o = o; cur.ot = ot; }
  if (ct >= cur.ct) { cur.c = c; cur.ct = ct; }
}
function trim(map) {
  if (map.size <= KEEP + 100) return;
  [...map.keys()].sort((a, b) => a - b).slice(0, map.size - KEEP).forEach((k) => map.delete(k));
}
function addTick(asset, time, price) {
  const s = slot(asset), t = toSec(time), v = +price;
  if (!(v > 0)) return;
  for (const p of PERIODS) { merge(s[p], p, t, v, v, v, v, t); trim(s[p]); }
  s.last = Math.max(s.last, t);
}
// A finished candle of length q seconds goes into every timeframe it fits into.
function addCandle(asset, t, o, h, l, c, q, nowSec) {
  const s = slot(asset);
  const end = Math.max(t, Math.min(t + q - 0.001, nowSec));
  for (const p of PERIODS) if (q <= p && p % q === 0) { merge(s[p], p, t, o, h, l, c, end); trim(s[p]); }
}

// Rows are [time, open, close, high, low, ...] or [time, open, high, low, close] or objects.
function readCandleRow(r) {
  if (Array.isArray(r)) {
    if (r.length < 5 || !isEpoch(r[0]) || !r.slice(1, 5).every(isNum)) return null;
    const [t, a, b, c, d] = r.slice(0, 5).map(Number);
    const fits = (o, h, l, cl) => h >= Math.max(o, cl) && l <= Math.min(o, cl);
    if (fits(a, c, d, b)) return { t: toSec(t), o: a, c: b, h: c, l: d };
    if (fits(a, b, c, d)) return { t: toSec(t), o: a, h: b, l: c, c: d };
    return null;
  }
  if (!r || typeof r !== 'object') return null;
  const t = r.time ?? r.t ?? r.from, o = r.open ?? r.o, h = r.high ?? r.max ?? r.h, l = r.low ?? r.min ?? r.l, c = r.close ?? r.c;
  if (!isEpoch(t) || ![o, h, l, c].every(isNum)) return null;
  return { t: toSec(t), o: +o, h: +h, l: +l, c: +c };
}
function readTickRow(r) {
  if (Array.isArray(r)) return isEpoch(r[0]) && isNum(r[1]) ? [r[0], r[1]] : null;
  if (r && typeof r === 'object' && isEpoch(r.time) && isNum(r.price ?? r.value)) return [r.time, r.price ?? r.value];
  return null;
}

function readHistory(obj) {
  const asset = canon(obj.asset);
  const q = +obj.period || 60;
  const nowSec = (Date.now() + serverOffset) / 1000;
  let used = false;
  // Raw ticks first, then ready candles (the server's candle values win).
  for (const list of [obj.history, obj.data, obj.candles]) {
    if (!Array.isArray(list)) continue;
    for (const row of list) {
      const c = readCandleRow(row);
      if (c) { addCandle(asset, c.t, c.o, c.h, c.l, c.c, q, nowSec); used = true; continue; }
      const k = readTickRow(row);
      if (k) { addTick(asset, k[0], k[1]); used = true; }
    }
  }
  return used;
}

function liveTick(asset, time, price) {
  addTick(canon(asset), time, price);
  serverOffset = toSec(time) * 1000 - Date.now();
  lastTickAt = Date.now();
}

// Walk any decoded message and pick up ticks, history and the instrument list.
function digest(x, depth = 0) {
  if (!x || typeof x !== 'object' || depth > 4) return false;
  let used = false;
  if (Array.isArray(x)) {
    // live quote: [asset, time, price, ...]
    if (typeof x[0] === 'string' && ASSET.test(x[0]) && isEpoch(x[1]) && isNum(x[2])) { liveTick(x[0], x[1], x[2]); return true; }
    // instrument list row: [id, symbol, name, type, ?, payout, ..., (14) isOpen, ...]
    if (isNum(x[0]) && typeof x[1] === 'string' && ASSET.test(x[1]) && x.length > 14) {
      const v = +x[5];
      if (v >= 1 && v <= 100) payouts.set(canon(x[1]), { v, open: x[14] !== false, t: Date.now() });
      return true;
    }
    for (const item of x) used = digest(item, depth + 1) || used;
    return used;
  }
  if (typeof x.asset === 'string' && ASSET.test(x.asset)) {
    if (Array.isArray(x.history) || Array.isArray(x.candles) || Array.isArray(x.data)) return readHistory(x);
    if (isEpoch(x.time) && isNum(x.price)) { liveTick(x.asset, x.time, x.price); return true; }
  }
  for (const v of Object.values(x)) used = digest(v, depth + 1) || used;
  return used;
}

const DATA_EVENT = /instrument|history|candle|quote|chart|depth/i;
function note(name, payload, used) {
  const e = events[name] || (events[name] = { n: 0, sample: null });
  e.n++;
  // Samples are kept for market-data messages only, never for account or login messages.
  if (!e.sample && (used || DATA_EVENT.test(name))) e.sample = JSON.stringify(payload).slice(0, 700);
}

// One WebSocket frame as reported by the DevTools protocol.
function onFrame(socketId, opcode, payloadData, sent) {
  try {
    let text = opcode === 2 ? null : payloadData;
    if (opcode === 2) {
      const buf = Buffer.from(payloadData, 'base64');
      text = buf.slice(buf[0] === 4 ? 1 : 0).toString('utf8');
    }
    const m = /^4[25](?:\d+-)?(?:\d+)?(\[.*)$/s.exec(text);
    if (sent) { // only used to learn which pair the chart asked for
      if (!m) return;
      const [name, body] = JSON.parse(m[1]);
      const a = typeof body === 'string' ? body : body && body.asset;
      if (/instruments\/update|depth|chart|history/i.test(name) && typeof a === 'string' && ASSET.test(a)) subscribed = canon(a);
      return;
    }
    frames++;
    if (m) {
      const [name, body] = JSON.parse(m[1]);
      if (body && JSON.stringify(body).includes('"_placeholder"')) { pendingBinary.set(socketId, name); return; }
      note(name, body, digest(body));
      return;
    }
    if (text[0] !== '[' && text[0] !== '{') return;
    const body = JSON.parse(text);
    const name = pendingBinary.get(socketId) || 'unnamed';
    pendingBinary.delete(socketId);
    note(name, body, digest(body));
  } catch (e) { /* pings and other non-JSON frames */ }
}

const stamp = (sec) => new Date(sec * 1000).toISOString().replace('T', ' ').slice(0, 19);

// Candles of one pair, same shape analysis.js already understands. Only the latest unbroken run is
// returned, so indicators are never computed across a hole (for example after switching pairs).
function getCandles(asset, period) {
  const s = store.get(canon(asset));
  const out = { values: [], offset: serverOffset, age: s && s.last ? (Date.now() + serverOffset) / 1000 - s.last : null };
  if (!s || !s[period]) return out;
  const all = [...s[period].values()].sort((a, b) => a.t - b.t);
  let from = all.length - 1;
  while (from > 0 && all[from].t - all[from - 1].t <= period * 4) from--;
  out.values = all.slice(Math.max(from, 0)).slice(-360)
    .map((c) => ({ datetime: stamp(c.t), open: c.o, high: c.h, low: c.l, close: c.c }));
  return out;
}
function getPayout(asset) {
  const p = payouts.get(canon(asset));
  return p ? { v: p.v, open: p.open, age: Date.now() - p.t } : null;
}
function status() {
  return {
    frames, subscribed, offset: serverOffset, tickAge: lastTickAt ? Date.now() - lastTickAt : null,
    assets: [...store].map(([a, s]) => ({ asset: a, candles1m: s[60].size })), payoutCount: payouts.size, events
  };
}
function reset() { store.clear(); payouts.clear(); pendingBinary.clear(); for (const k of Object.keys(events)) delete events[k]; serverOffset = lastTickAt = frames = 0; subscribed = null; }

module.exports = { onFrame, getCandles, getPayout, status, reset };
