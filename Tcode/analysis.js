// Pure analysis functions. Loaded in the renderer via <script>.
const IV_MS = { '1min': 60000, '5min': 300000, '15min': 900000 };
// Higher timeframe used as a trend filter, built locally from the same candles (no extra API credits).
const HTF_FACTOR = { '1min': 5, '5min': 3, '15min': 4 };
const HTF_NAME = { '1min': '5-min', '5min': '15-min', '15min': '1-hour' };

function aggregate(cs, ms, f, now) {
  const span = ms * f, out = [];
  let cur = null;
  for (const c of cs) {
    const b = Math.floor(c.t / span) * span;
    if (!cur || cur.t !== b) { if (cur) out.push(cur); cur = { t: b, o: c.o, h: c.h, l: c.l, c: c.c, n: 1 }; }
    else { cur.h = Math.max(cur.h, c.h); cur.l = Math.min(cur.l, c.l); cur.c = c.c; cur.n++; }
  }
  if (cur) out.push(cur);
  return out.filter((b) => b.t + span <= now && b.n >= f - 1); // fully closed buckets only
}
// Rolling ATR series, used to tell a dead market or a news spike from normal movement.
function atrSeries(cs, p = 14) {
  const tr = [];
  for (let i = 1; i < cs.length; i++)
    tr.push(Math.max(cs[i].h - cs[i].l, Math.abs(cs[i].h - cs[i - 1].c), Math.abs(cs[i].l - cs[i - 1].c)));
  const out = [];
  for (let i = p - 1; i < tr.length; i++) out.push(tr.slice(i - p + 1, i + 1).reduce((a, b) => a + b, 0) / p);
  return out;
}

function ema(a, p) {
  const k = 2 / (p + 1), r = [a[0]];
  for (let i = 1; i < a.length; i++) r.push(a[i] * k + r[i - 1] * (1 - k));
  return r;
}
function rsiSeries(c, p = 14) {
  let g = 0, l = 0;
  for (let i = 1; i <= p; i++) { const d = c[i] - c[i - 1]; d >= 0 ? (g += d) : (l -= d); }
  g /= p; l /= p;
  const out = Array(p).fill(null);
  out.push(l === 0 ? 100 : 100 - 100 / (1 + g / l));
  for (let i = p + 1; i < c.length; i++) {
    const d = c[i] - c[i - 1];
    g = (g * (p - 1) + Math.max(d, 0)) / p;
    l = (l * (p - 1) + Math.max(-d, 0)) / p;
    out.push(l === 0 ? 100 : 100 - 100 / (1 + g / l));
  }
  return out;
}
function macdHist(c) {
  const e12 = ema(c, 12), e26 = ema(c, 26);
  const line = c.map((_, i) => e12[i] - e26[i]);
  const sig = ema(line, 9);
  return line.map((v, i) => v - sig[i]);
}
function bollinger(c, p = 20, k = 2) {
  const s = c.slice(-p), m = s.reduce((a, b) => a + b, 0) / p;
  const sd = Math.sqrt(s.reduce((a, b) => a + (b - m) ** 2, 0) / p);
  return { mid: m, up: m + k * sd, lo: m - k * sd };
}
function stochK(cs, i, p = 14) {
  const w = cs.slice(i - p + 1, i + 1);
  const hh = Math.max(...w.map((x) => x.h)), ll = Math.min(...w.map((x) => x.l));
  return hh === ll ? 50 : ((cs[i].c - ll) / (hh - ll)) * 100;
}
function atr(cs, p = 14) {
  const s = cs.slice(-p - 1); let sum = 0;
  for (let i = 1; i < s.length; i++)
    sum += Math.max(s[i].h - s[i].l, Math.abs(s[i].h - s[i - 1].c), Math.abs(s[i].l - s[i - 1].c));
  return sum / p;
}
function swings(cs, n = 3, lookback = 100) {
  const s = cs.slice(-lookback), res = [], sup = [];
  for (let i = n; i < s.length - n; i++) {
    const hi = s.slice(i - n, i + n + 1).every((x) => x.h <= s[i].h);
    const lo = s.slice(i - n, i + n + 1).every((x) => x.l >= s[i].l);
    if (hi) res.push(s[i].h);
    if (lo) sup.push(s[i].l);
  }
  return { res, sup };
}

function parseCandles(values) {
  return values
    .map((v) => ({ t: Date.parse(v.datetime.replace(' ', 'T') + 'Z'), o: +v.open, h: +v.high, l: +v.low, c: +v.close }))
    .filter((c) => !isNaN(c.t))
    .sort((a, b) => a.t - b.t);
}

// Shape of one candle. Wick percentages are what the last 10–15 seconds leave behind:
// a long upper wick means sellers won the close; a long lower wick means buyers did.
function candleParts(c) {
  const rng = Math.max(c.h - c.l, 1e-12);
  const upper = c.h - Math.max(c.o, c.c);
  const lower = Math.min(c.o, c.c) - c.l;
  const body = Math.abs(c.c - c.o);
  return {
    rng, body, upper, lower,
    bodyPct: body / rng, upperPct: upper / rng, lowerPct: lower / rng,
    bull: c.c > c.o, bear: c.c < c.o,
    mid: (c.h + c.l) / 2,
    closePos: (c.c - c.l) / rng
  };
}
function isIndecision(p) {
  return p.upperPct >= 0.28 && p.lowerPct >= 0.28 && p.bodyPct <= 0.40;
}
function isBullReject(p) {
  return p.lowerPct >= 0.52 && p.bodyPct <= 0.42 && p.upperPct <= 0.25 && p.closePos >= 0.55;
}
function isBearReject(p) {
  return p.upperPct >= 0.52 && p.bodyPct <= 0.42 && p.lowerPct <= 0.25 && p.closePos <= 0.45;
}
function isStrongBull(p) {
  return p.bull && p.bodyPct >= 0.58 && p.upperPct <= 0.22 && p.closePos >= 0.68;
}
function isStrongBear(p) {
  return p.bear && p.bodyPct >= 0.58 && p.lowerPct <= 0.22 && p.closePos <= 0.32;
}

// Returns analysis for one pair. `now` is injectable for testing.
// Wick, EMA and support/resistance are read from CLOSED candles only.
// The live candle is ignored until its last 15 seconds, and then only to cancel a call
// if momentum has already flipped. A forming wick is not a signal.
function analyze(pair, values, interval, now = Date.now()) {
  const ms = IV_MS[interval];
  const all = parseCandles(values);
  const cs = all.filter((c) => c.t + ms <= now);
  if (cs.length < 60) return { pair, error: 'Not enough candles' };

  const forming = all.find((c) => c.t <= now && now < c.t + ms) || null;
  const last = cs[cs.length - 1];
  const stale = !forming && now - (last.t + ms) > Math.max(4 * ms, 10 * 60000);
  const closes = cs.map((c) => c.c);
  const price = forming ? forming.c : last.c;
  const i = cs.length - 1;
  const a = atr(cs) || 1e-9;

  const e9s = ema(closes, 9), e21s = ema(closes, 21), e50s = ema(closes, 50);
  const e9 = e9s[i], e21 = e21s[i], e50 = e50s[i];
  const { res, sup } = swings(cs, 2, 80);
  const look = cs.slice(Math.max(0, i - 24), i - 1);
  const localSup = look.length ? Math.min(...look.map((c) => c.l)) : null;
  const localRes = look.length ? Math.max(...look.map((c) => c.h)) : null;

  const cur = candleParts(cs[i]), prev = candleParts(cs[i - 1]);
  const clamp = (x) => Math.max(-1, Math.min(1, x));

  // ---- 1. Candle wick (closed candles only) ----
  // A rejection wick is only tradable after the NEXT candle closes in the same direction.
  // The last 10–15 seconds of a live candle still change the wick, so the live candle never counts.
  let wickV = 0, wickNote = 'No clear wick or strong body', waiting = false, indecision = false;
  if (isIndecision(cur)) {
    indecision = true; wickV = 0;
    wickNote = 'Both wicks long — buyers and sellers equal, skip';
  } else if (isStrongBull(cur)) {
    wickV = isBullReject(prev) ? 1 : 0.9;
    wickNote = isBullReject(prev)
      ? 'Strong green after a lower-wick rejection'
      : 'Strong green candle, close held near the high';
  } else if (isStrongBear(cur)) {
    wickV = isBearReject(prev) ? -1 : -0.9;
    wickNote = isBearReject(prev)
      ? 'Strong red after an upper-wick rejection'
      : 'Strong red candle, close held near the low';
  } else if (isBullReject(prev) && cs[i].c >= prev.mid && !cur.bear) {
    wickV = 0.85; wickNote = 'Lower wick confirmed — next candle held up';
  } else if (isBearReject(prev) && cs[i].c <= prev.mid && !cur.bull) {
    wickV = -0.85; wickNote = 'Upper wick confirmed — next candle held down';
  } else if (isBullReject(prev) && cur.bear && cs[i].c < prev.mid) {
    wickV = 0; wickNote = 'Lower wick failed — the next candle closed down';
  } else if (isBearReject(prev) && cur.bull && cs[i].c > prev.mid) {
    wickV = 0; wickNote = 'Upper wick failed — the next candle closed up';
  } else if (isBullReject(cur)) {
    waiting = true; wickV = 0.3;
    wickNote = 'Lower wick just printed — wait for the next candle to close up';
  } else if (isBearReject(cur)) {
    waiting = true; wickV = -0.3;
    wickNote = 'Upper wick just printed — wait for the next candle to close down';
  } else {
    wickV = clamp((cur.closePos - 0.5) * 0.5);
    wickNote = 'Close was mixed, no rejection and no strong body';
  }

  // ---- 2. EMA 9 / 21: trend plus a pullback that rejects the EMA zone ----
  const slope = e9 - e9s[i - 3];
  const upTrend = e9 > e21 && slope > a * 0.08, dnTrend = e9 < e21 && -slope > a * 0.08;
  // A real EMA rejection: the wick pokes into the 9/21 zone and the close comes back out.
  // A normal candle sitting just above EMA9 is "holding", not a rejection.
  const touchedEma = (k, side) => {
    const c = cs[k], fast = e9s[k], slow = e21s[k], p = candleParts(c), pad = a * 0.2;
    if (side === 'up') {
      const into = fast > slow && c.l <= fast + pad && c.l >= Math.min(fast, slow) - a * 0.55;
      return into && c.c > fast && p.lowerPct >= 0.34;
    }
    const into = fast < slow && c.h >= fast - pad && c.h <= Math.max(fast, slow) + a * 0.55;
    return into && c.c < fast && p.upperPct >= 0.34;
  };
  const emaRejectUp = touchedEma(i, 'up') || touchedEma(i - 1, 'up');
  const emaRejectDn = touchedEma(i, 'dn') || touchedEma(i - 1, 'dn');
  const extendedUp = price > e9 + a * 2.2, extendedDn = price < e9 - a * 2.2;
  let emaV = 0, emaNote = 'EMA9 and EMA21 are flat';
  if (upTrend && emaRejectUp) { emaV = 1; emaNote = 'Uptrend, price rejected off 9/21 EMA'; }
  else if (dnTrend && emaRejectDn) { emaV = -1; emaNote = 'Downtrend, price rejected off 9/21 EMA'; }
  else if (upTrend && !extendedUp && price >= e21) { emaV = 1; emaNote = 'EMA9 above EMA21, price holding the EMA'; }
  else if (dnTrend && !extendedDn && price <= e21) { emaV = -1; emaNote = 'EMA9 below EMA21, price holding the EMA'; }
  else if (upTrend && extendedUp) { emaV = 0.4; emaNote = 'Uptrend, but price is stretched above EMA9'; }
  else if (dnTrend && extendedDn) { emaV = -0.4; emaNote = 'Downtrend, but price is stretched below EMA9'; }
  else if (e9 > e21) { emaV = 0.35; emaNote = 'EMA9 above EMA21, slope not clear yet'; }
  else if (e9 < e21) { emaV = -0.35; emaNote = 'EMA9 below EMA21, slope not clear yet'; }

  // ---- 3. Support / resistance: rejection and false break back inside the level ----
  const nearLevel = (level, c) => Math.abs(c.l - level) <= a * 1.15 || Math.abs(c.h - level) <= a * 1.15 || Math.abs(c.c - level) <= a * 1.15;
  const sweptSup = (c, level) => nearLevel(level, c) && c.l < level && c.c > level;
  const sweptRes = (c, level) => nearLevel(level, c) && c.h > level && c.c < level;
  const supLevels = sup.concat(localSup === null ? [] : [localSup]);
  const resLevels = res.concat(localRes === null ? [] : [localRes]);
  const recent = [cs[i], cs[i - 1]];
  const bullSweep = supLevels.some((level) => recent.some((c) => sweptSup(c, level)));
  const bearSweep = resLevels.some((level) => recent.some((c) => sweptRes(c, level)));
  const nearest = (arr, pred) => arr.reduce((b, x) => (pred(x) && (b === null || Math.abs(x - price) < Math.abs(b - price)) ? x : b), null);
  const s1 = nearest(supLevels, (x) => x <= price + a * 0.15);
  const r1 = nearest(resLevels, (x) => x >= price - a * 0.15);
  const distS = s1 === null ? Infinity : price - s1;
  const distR = r1 === null ? Infinity : r1 - price;
  let srV = 0, srNote = 'Mid-range, no support or resistance nearby';
  if (distS < a * 0.5 && distR < a * 0.5) { srV = 0; srNote = 'Squeezed between support and resistance'; }
  else if (bullSweep && !bearSweep) { srV = 1; srNote = 'Support held — false break closed back above'; }
  else if (bearSweep && !bullSweep) { srV = -1; srNote = 'Resistance held — false break closed back below'; }
  else if (distS < a * 0.8 && distS <= distR) { srV = 0.7; srNote = 'Price is at support'; }
  else if (distR < a * 0.8 && distR < distS) { srV = -0.7; srNote = 'Price is at resistance'; }

  // Direction comes only from these three. Oscillators are not allowed to manufacture a high score.
  const lean = emaV * 1.2 + srV + wickV * 1.4;
  const dir = lean >= 0 ? 'UP' : 'DOWN';
  const sign = dir === 'UP' ? 1 : -1;
  const aligned = { ema: emaV * sign, sr: srV * sign, wick: wickV * sign };
  const strongN = ['ema', 'sr', 'wick'].filter((k) => aligned[k] >= 0.55).length;
  const opposeN = ['ema', 'sr', 'wick'].filter((k) => aligned[k] <= -0.35).length;

  // Two clean confirmations land near 80. A third one pushes it higher.
  // One indicator on its own stays well under a tradable score.
  let confidence = Math.round(
    Math.max(0, aligned.ema) * 36 +
    Math.max(0, aligned.sr) * 30 +
    Math.max(0, aligned.wick) * 40 -
    Math.max(0, -aligned.ema) * 24 -
    Math.max(0, -aligned.sr) * 20 -
    Math.max(0, -aligned.wick) * 28
  );
  const confluence = strongN >= 2 && opposeN === 0 && aligned.wick >= 0.55 && !indecision && !waiting;
  if (confluence) confidence += 16;

  // Higher timeframe agrees or not. It trims the score; a clear 9/21 + wick + level can still pass.
  let htfDir = 0;
  const hb = aggregate(cs, ms, HTF_FACTOR[interval], now);
  if (hb.length >= 30) {
    const hc = hb.map((x) => x.c), h9 = ema(hc, 9), h21 = ema(hc, 21), n = hc.length - 1;
    if (h9[n] > h21[n] && h21[n] > h21[n - 3] && hc[n] > h21[n]) htfDir = 1;
    else if (h9[n] < h21[n] && h21[n] < h21[n - 3] && hc[n] < h21[n]) htfDir = -1;
  }
  const htfAgainst = htfDir !== 0 && htfDir !== (dir === 'UP' ? 1 : -1);
  if (htfAgainst) confidence -= 8;

  // Last 15 seconds of the live candle: if it has already turned against the setup, stand down.
  // Earlier than that the wick is still changing, so the live candle is not read at all.
  const LATE_MS = 15000;
  const into = forming ? now - forming.t : 0;
  let lateFlip = false;
  if (forming && into >= ms - LATE_MS && into < ms) {
    const fp = candleParts(forming);
    const against = dir === 'UP'
      ? (forming.c < forming.o && forming.c < last.c) || (fp.upperPct >= 0.45 && fp.closePos < 0.5)
      : (forming.c > forming.o && forming.c > last.c) || (fp.lowerPct >= 0.45 && fp.closePos > 0.5);
    if (against) lateFlip = true;
  }
  if (lateFlip) confidence -= 30;
  confidence = Math.max(0, Math.min(100, confidence));

  const votes = [
    { name: 'EMA 9/21', v: clamp(emaV), w: 1.2, note: emaNote },
    { name: 'Support/Resist', v: clamp(srV), w: 1, note: srNote },
    { name: 'Candle wick', v: clamp(wickV), w: 1.4, note: wickNote }
  ];
  const agree = votes.filter((x) => Math.sign(x.v) === sign && Math.abs(x.v) >= 0.55).length;

  let confirmWhy = '';
  if (lateFlip) confirmWhy = 'the live candle flipped in the last 15 seconds, so this call is cancelled';
  else if (indecision) confirmWhy = 'both wicks are long — the candle is indecision, not a setup';
  else if (waiting) confirmWhy = 'the wick just closed and is not confirmed yet. The next candle must close the same way. A live wick can still change in the last 10–15 seconds';
  else if (aligned.wick < 0.55) confirmWhy = 'the closed candle does not confirm this direction (wick or body is opposite or weak)';
  else if (opposeN > 0) confirmWhy = 'EMA, level and wick do not agree with each other';
  else if (strongN < 2) confirmWhy = 'needs at least two of: 9/21 EMA, support/resistance, wick rejection';
  else if (confidence < 60) confirmWhy = 'confluence is there but the score is still under 60%';
  const confirmOk = confirmWhy === '';

  const bits = [];
  if (aligned.wick >= 0.55) bits.push(dir === 'UP' ? 'bullish wick' : 'bearish wick');
  if (aligned.ema >= 0.55) bits.push(dir === 'UP' ? '9/21 EMA up' : '9/21 EMA down');
  if (aligned.sr >= 0.55) bits.push(dir === 'UP' ? 'support holding' : 'resistance holding');
  const setup = bits.length ? bits.join(' + ') : 'No confluence';

  const as = atrSeries(cs), recentAtr = as.slice(-120).sort((x, y) => x - y);
  const atrRatio = recentAtr.length >= 30 ? as[as.length - 1] / (recentAtr[Math.floor(recentAtr.length / 2)] || 1e-9) : 1;
  const volOk = atrRatio >= 0.5 && atrRatio <= 2.6;
  const trendStrength = Math.abs(e21 - e50) / a;
  const regime = trendStrength >= 0.8 ? 'trend' : 'range';
  const atrPct = (a / (last.c || price)) * 100;

  return {
    pair, dir, confidence, agree, votes, price, atrPct, stale, htfDir, htfAgainst, htfName: HTF_NAME[interval], atrRatio, volOk,
    lastClose: last.t + ms,
    regime, setup, confirmOk, confirmWhy, lateFlip, waiting, indecision,
    entryT: (Math.floor(now / ms) + 1) * ms, // next candle open, after the closed-candle read
    expiryT: (Math.floor(now / ms) + 2) * ms,
    candles: cs.slice(-20).map((c) => ({ ...c, closed: true }))
  };
}

if (typeof module !== 'undefined') module.exports = { analyze, parseCandles, IV_MS };
