const $ = (s) => document.querySelector(s);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const fmtTime = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const fmtDT = (t) => new Date(t).toLocaleString([], { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });

let lastScanMsg = '', lastBestKey = '', armed = null;
let cfg, journal = [], results = [], best = null, busy = false, autoTimer = null, lastScanAt = 0;
let activePair = null;           // the pair whose chart is open on Quotex right now
const VOL_MIN_PCT = 0.002; // skip pairs that are almost flat
const PAY_FRESH_MS = 90000;      // a payout read from the Quotex page within this time counts as "live"
const FEED_PAY_FRESH_MS = 600000; // same for the payout list received by the page
const MIN_PAYOUT = 80;
// Fewest candles needed so that the higher-timeframe trend filter really works (30 higher candles).
const MIN_CANDLES = { '1min': 155, '5min': 93, '15min': 124 };
const PERIOD = { '1min': 60, '5min': 300, '15min': 900 };
// "EUR/USD (OTC)" <-> "EURUSD_otc"
const assetOf = (pair) => pair.slice(0, 7).replace('/', '') + (/\(OTC\)/.test(pair) ? '_otc' : '');

// ---------- open chart & payout (profit %) ----------
// The pair open on Quotex = the pair printed in the trade panel that holds the Buy/Sell buttons.
function qxActivePairFn() {
  const vis = (e) => { const r = e.getBoundingClientRect(); return r.width > 40 && r.height > 20; };
  let node = [...document.querySelectorAll('button, div, a')]
    .filter((e) => ['buy', 'up'].includes((e.innerText || '').trim().toLowerCase()) && vis(e)).pop();
  for (let i = 0; i < 10 && node; i++) {
    node = node.parentElement;
    if (!node) break;
    const m = (node.innerText || '').match(/([A-Z]{3}\/[A-Z]{3})(\s*\(OTC\))?/);
    if (m) return m[1] + (m[2] ? ' (OTC)' : '');
  }
  return null;
}
// Profit % that Quotex shows next to each pair. OTC and non-OTC are kept apart, their payouts differ.
function qxReadPayoutsFn() {
  const clean = (s) => (s || '').replace(/\s+/g, ' ').trim();
  const NAME = /[A-Z]{3}\/[A-Z]{3}(?: ?\(OTC\))?/g;
  const out = {};
  const leaves = [...document.querySelectorAll('body *')].filter((e) =>
    !e.children.length && /^[A-Z]{3}\/[A-Z]{3}( ?\(OTC\))?$/.test(clean(e.textContent)) && e.getClientRects().length > 0);
  for (const leaf of leaves) {
    let node = leaf.parentElement;
    for (let d = 0; d < 4 && node; d++, node = node.parentElement) {
      const t = clean(node.innerText);
      const names = [...new Set((t.match(NAME) || []).map((n) => n.slice(0, 7) + (n.includes('OTC') ? ' (OTC)' : '')))];
      if (names.length > 1) break; // climbed into a container holding several pairs
      const pcts = [...t.matchAll(/(\d{1,3})\s*%/g)];
      if (pcts.length > 1) break;
      if (pcts.length === 1) { const v = +pcts[0][1]; if (names[0] && v >= 30 && v <= 100 && out[names[0]] === undefined) out[names[0]] = v; break; }
    }
  }
  return out;
}
const inPage = (fn, ms, fallback) => {
  try { return withTimeout($('#wv').executeJavaScript('(' + fn.toString() + ')()'), ms, fallback).catch(() => fallback); }
  catch (e) { return Promise.resolve(fallback); } // webview not ready yet
};
async function readActivePair() { return inPage(qxActivePairFn, 3000, null); }
async function readPayouts() {
  const seen = await inPage(qxReadPayoutsFn, 3000, null);
  if (!seen) return;
  cfg.payoutCache = cfg.payoutCache || {};
  for (const [pair, v] of Object.entries(seen)) cfg.payoutCache[pair] = { v, t: Date.now() };
}
const feedPay = {}; // pair -> { v, t } from the instrument list the page received
// Only a fresh value counts. Unknown payout means "do not trade".
function payoutFor(pair) {
  const c = (cfg.payoutCache || {})[pair];
  if (c && Date.now() - c.t <= PAY_FRESH_MS) return c.v;
  const f = feedPay[pair];
  return f && Date.now() - f.t <= FEED_PAY_FRESH_MS ? f.v : null;
}
const minPay = () => Math.max(MIN_PAYOUT, cfg.minPayout || MIN_PAYOUT);
function payTag(pair) {
  const p = payoutFor(pair);
  if (p === null) return '<span class="pay none" title="Payout not visible on Quotex.">(–%)</span>';
  return `<span class="pay ${p < minPay() ? 'low' : ''}">(${p}%)</span>`;
}
async function feedFor(pair) {
  const d = await window.api.feedGet({ asset: assetOf(pair), period: PERIOD[cfg.interval], webviewId: $('#wv').getWebContentsId() });
  if (d.payout) feedPay[pair] = { v: d.payout.v, t: Date.now() - d.payout.age };
  // Candle times follow the Quotex server. A whole half-hour difference is only a time-zone label.
  d.shift = Math.round(d.offset / 1800000) * 1800000;
  if (d.shift) d.values = d.values.map((v) => ({ ...v,
    datetime: new Date(Date.parse(v.datetime.replace(' ', 'T') + 'Z') - d.shift).toISOString().replace('T', ' ').slice(0, 19) }));
  return d;
}

// ---------- statistics & protection ----------
const breakevenPct = (pay) => 10000 / (100 + pay);
function wilson(w, n, z = 1.96) { // 95% range of the true win rate
  if (!n) return [0, 1];
  const p = w / n, d = 1 + z * z / n, c = p + z * z / (2 * n), m = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n));
  return [(c - m) / d, (c + m) / d];
}
// Stops trading after a losing streak or too many trades in a day. Protects the balance from tilt.
function pauseInfo() {
  const taken = journal.filter((j) => j.src === 'taken');
  const done = taken.filter((j) => j.result === 'win' || j.result === 'loss').sort((a, b) => b.expiryT - a.expiryT);
  let streak = 0;
  for (const j of done) { if (j.result === 'loss') streak++; else break; }
  const maxStreak = cfg.maxLossStreak || 3;
  if (streak >= maxStreak) {
    const until = done[0].expiryT + 20 * 60000;
    if (Date.now() < until) return 'paused after ' + streak + ' losses in a row, until ' + fmtTime(until);
  }
  const today = new Date().toDateString();
  const n = taken.filter((j) => new Date(j.entryT).toDateString() === today).length;
  if (n >= (cfg.maxTradesDay || 12)) return 'daily limit of ' + (cfg.maxTradesDay || 12) + ' trades reached';
  return null;
}
// Your own recorded results on this pair: if it has clearly lost money over 30+ signals, stop calling it.
function pairEdgeBlock(pair) {
  const d = journal.filter((j) => j.pair === pair && (j.result === 'win' || j.result === 'loss'));
  if (d.length < 30) return null;
  const wr = (d.filter((j) => j.result === 'win').length / d.length) * 100, be = breakevenPct(payoutFor(pair) || minPay());
  return wr < be ? 'your own results on this pair are ' + Math.round(wr) + '% over ' + d.length + ' signals (needs ' + be.toFixed(0) + '%)' : null;
}

// Why a pair does not qualify as a trade (empty list = it qualifies).
function whyNot(r) {
  const why = [], pay = payoutFor(r.pair);
  if (r.stale) why.push('market data is stale');
  if (!r.confirmOk) why.push(r.confirmWhy || 'EMA, support/resistance and wick do not confirm');
  if (r.confidence < cfg.minConfidence) why.push('score ' + r.confidence + '% is below ' + cfg.minConfidence + '%');
  if (r.atrPct < VOL_MIN_PCT) why.push('price is moving too little');
  if (pay === null) why.push('profit % could not be read from Quotex');
  else if (pay < minPay()) why.push('profit ' + pay + '% is below your minimum ' + minPay() + '%');
  if (r.volOk === false) why.push(r.atrRatio < 0.5 ? 'market is too quiet right now' : 'volatility spike (possible news)');
  const edge = pairEdgeBlock(r.pair); if (edge) why.push(edge);
  const paused = pauseInfo(); if (paused) why.push(paused);
  return why;
}

function beep() {
  try {
    const ac = new (window.AudioContext || window.webkitAudioContext)();
    const o = ac.createOscillator(), g = ac.createGain();
    o.frequency.value = 880; g.gain.value = 0.08; o.connect(g); g.connect(ac.destination);
    o.start(); o.stop(ac.currentTime + 0.25);
  } catch (e) {}
}
const withTimeout = (p, ms, fallback) => Promise.race([p, new Promise((res) => setTimeout(() => res(fallback), ms))]);

function setStatus(msg, err = false) { const s = $('#status'); s.textContent = msg; s.className = err ? 'err' : ''; }

// ---------- scan: only the chart that is open on Quotex ----------
async function runScan() {
  if (busy) return;
  busy = true; $('#scan').disabled = true;
  const fail = (msg) => { results = []; best = null; lastScanMsg = msg; render(); setStatus(msg, true); };
  try {
    const pair = await readActivePair();
    if (!pair) return fail('Open a currency pair chart on the Quotex demo page (log in first).');
    activePair = pair;
    setStatus('Scanning ' + pair + '…');
    await readPayouts();
    const d = await feedFor(pair);
    if (!d.attached) return fail('Cannot read the chart feed. Close DevTools on the Quotex view and press ⟳.');
    resolvePending(await pendingData());
    const need = MIN_CANDLES[cfg.interval];
    if (!d.values.length) return fail('No chart data for ' + pair + ' yet. Press ⟳ once and wait for the chart to load.');
    if (d.values.length < need) return fail(pair + ': ' + d.values.length + ' of ' + need + ' candles loaded. Drag the chart to load older candles, or keep it open.');

    let r;
    try { r = analyze(pair, d.values, cfg.interval); }
    catch (e) { r = { pair, error: e.message }; }
    if (!r.error && (d.age === null || d.age > 15)) r.stale = true; // no tick for 15 s: chart is not live
    results = [r];
    lastScanAt = Date.now();
    best = !r.error && !r.stale && whyNot(r).length === 0 ? r : null;

    if (best) {
      logSignal(best);
      const key = best.pair + best.entryT;
      if (key !== lastBestKey) { lastBestKey = key; beep(); }
    }
    render();

    lastScanMsg = r.stale ? pair + ': the chart is not receiving live prices. No signals.'
      : 'Scanned ' + pair + ' at ' + fmtTime(lastScanAt) + ' (' + d.values.length + ' candles).';
    const drift = Math.round((d.offset - d.shift) / 1000);
    if (Math.abs(drift) >= 3) lastScanMsg += ' Warning: PC clock differs from Quotex by ' + Math.abs(drift) + ' s, sync your Windows time.';
    setStatus(lastScanMsg, !!r.stale);
  } catch (e) {
    fail('Scan failed: ' + e.message);
  } finally {
    busy = false; $('#scan').disabled = false;
  }
}

// When you switch the chart on Quotex, cancel anything armed and scan the new chart.
async function watchChart() {
  if (busy || firing) return;
  const pair = await readActivePair();
  if (!pair || pair === activePair) return;
  activePair = pair;
  if (armed) { clearTimeout(armed.timer); armed = null; }
  results = []; best = null; render();
  setTimeout(runScan, 1500); // give the new chart time to load its history
}

// ---------- one-click trade on the Quotex demo page ----------
// The button finds Quotex's Buy/Sell button, checks that the page is the DEMO account and that the
// pair open on Quotex is the pair of the signal, then clicks with real mouse input events.
function qxLocate(dir, pair, act) {
  const fn = function (dir, pair, act) {
    const body = document.body.innerText || '';
    // Demo check: the demo page URL, or the "DEMO ACCOUNT" label (words may sit on separate lines).
    const urlDemo = /demo/i.test(location.pathname);
    const textDemo = /DEMO\s*ACCOUNT/i.test(body);
    const liveShown = /LIVE\s*ACCOUNT|REAL\s*ACCOUNT/i.test(body) && !textDemo;
    if (liveShown || !(urlDemo || textDemo)) return { ok: false, msg: 'Could not confirm the DEMO account (page: ' + location.pathname + '), so no trade was placed.' };
    const want = dir === 'UP' ? 'buy' : 'sell';
    const vis = (e) => { const r = e.getBoundingClientRect(); return r.width > 40 && r.height > 20; };
    let c = [...document.querySelectorAll('button, div, a')]
      .filter((e) => (e.innerText || '').trim().toLowerCase() === want && vis(e));
    if (!c.length) return { ok: false, msg: 'Could not find the ' + (dir === 'UP' ? 'Buy' : 'Sell') + ' button on the Quotex page.' };
    c = c.filter((e) => !c.some((o) => o !== e && o.contains(e)));
    const btn = c[0];
    let node = btn, shown = null;
    for (let i = 0; i < 10 && node && !shown; i++) {
      node = node.parentElement;
      if (!node) break;
      const m = (node.innerText || '').match(/([A-Z]{3}\/[A-Z]{3})(\s*\(OTC\))?/);
      if (m) { shown = m[1] + (m[2] ? ' (OTC)' : ''); }
    }
    if (!shown) return { ok: false, msg: 'Could not confirm which pair is open on Quotex, so no trade was placed.' };
    if (shown !== pair) return { ok: false, msg: 'Quotex has ' + shown + ' open but the signal is for ' + pair + '. Open ' + pair + ' on Quotex and try again.' };
    const r = btn.getBoundingClientRect();
    return { ok: true, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  };
  const code = '(' + fn.toString() + ')(' + JSON.stringify(dir) + ',' + JSON.stringify(pair) + ',' + JSON.stringify(act || '') + ')';
  return withTimeout($('#wv').executeJavaScript(code), 4000, { ok: false, msg: 'The Quotex page did not respond.' });
}

// Reads how many trades Quotex shows. The "Trades N" badge on Quotex lags behind (it can stay at 0 while
// trades are already running), so the main signal is the number of running-trade rows (pair + countdown).
function qxCounts(pair) {
  const fn = function (pair) {
    const t = document.body.innerText || '';
    const rowRe = /([A-Z]{3}\/[A-Z]{3})(\s*\(OTC\))?\s+\d{1,2}:\d{2}:\d{2}/g;
    let rows = 0, pairRows = 0, m;
    while ((m = rowRe.exec(t))) { rows++; if (m[1] + (m[2] ? ' (OTC)' : '') === pair) pairRows++; }
    let open = 0, pending = 0;
    const b = t.match(/Trades\s+(\d+)(?:\s+(\d+))?/i);
    if (b) { open = +b[1]; pending = +(b[2] || 0); }
    return { open, pending, rows, pairRows };
  };
  return withTimeout($('#wv').executeJavaScript('(' + fn.toString() + ')(' + JSON.stringify(pair) + ')'), 2000, null);
}
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

async function waitForTrade(before, pair) {
  for (let i = 0; i < 20; i++) { // up to ~6 s
    await sleep(300);
    const now = await qxCounts(pair);
    if (!now) continue;
    if (now.rows > before.rows || now.pairRows > before.pairRows || now.open > before.open) return 'opened';
    if (now.pending > before.pending) return 'pending';
  }
  return 'none';
}

// ONE click only. A second click is never sent automatically: if Quotex is slow to show the trade,
// retrying is exactly what used to open duplicate trades.
async function qxTrade(dir, pair) {
  try {
    const loc = await qxLocate(dir, pair);
    if (!loc.ok) return loc;
    const before = await qxCounts(pair);

    const c1 = await window.api.click({ id: $('#wv').getWebContentsId(), x: loc.x, y: loc.y });
    if (!c1.ok) return c1;
    if (!before) return { ok: true, clicked: true, unverified: true };

    const res = await waitForTrade(before, pair);
    if (res === 'opened') return { ok: true, clicked: true };
    if (res === 'pending') return { ok: false, clicked: true, msg: 'Quotex created a PENDING order instead of a live trade. Turn OFF the \"Pending trade\" switch on Quotex and cancel that pending order.' };
    return { ok: true, clicked: true, unverified: true };
  } catch (e) { return { ok: false, msg: 'Trade click failed: ' + e.message }; }
}

let firing = false;               // a trade click is in progress
const placedKeys = new Map();     // pair|entry candle -> time; one trade per pair per candle, ever

async function placeTrade(pair) {
  if (firing) { setStatus('A trade is being placed right now. Please wait a few seconds.', true); return; }
  if (!(armed && armed.pair === pair)) { const pz = pauseInfo(); if (pz) { setStatus('Trading is ' + pz + '.', true); return; } }
  if (armed) {
    const was = armed.pair;
    clearTimeout(armed.timer); armed = null;
    setStatus('Cancelled the armed trade on ' + was + '.');
    renderBest(); renderTable();
    if (was === pair) return;
  }
  const b = results.find((x) => x.pair === pair && !x.error && !x.stale);
  if (!b) return;
  const ms = IV_MS[cfg.interval];
  const wait = b.entryT - Date.now();
  if (wait < -ms * 0.25) { setStatus('The entry window has passed. Scan again for the next signal.', true); return; }
  if (wait > 400) { // arm: fires exactly when the entry candle opens
    armed = { pair, timer: setTimeout(() => fireTrade(b), wait) };
    setStatus('Armed: ' + b.dir + ' on ' + pair + ' will be placed at ' + fmtTime(b.entryT) + '. Click again to cancel.');
    renderBest(); renderTable();
    return;
  }
  fireTrade(b);
}

async function fireTrade(b) {
  armed = null;
  const key = b.pair + '|' + b.entryT + '|' + cfg.interval;
  if (firing) return;
  if (placedKeys.has(key)) { setStatus('A trade on ' + b.pair + ' was already sent for this candle. Skipped to avoid a duplicate.', true); renderBest(); renderTable(); return; }
  firing = true;
  placedKeys.set(key, Date.now()); // locked BEFORE clicking so nothing can double-fire
  setStatus('Placing ' + b.dir + ' on ' + b.pair + '…');
  try {
    await readPayouts();
    await feedFor(b.pair);
    const pay = payoutFor(b.pair);
    if (pay === null || pay < minPay()) {
      placedKeys.delete(key);
      setStatus('Not placed: profit on ' + b.pair + ' is ' + (pay === null ? 'unknown' : pay + '%') + ', minimum is ' + minPay() + '%.', true);
      beep(); return;
    }
    const r = await qxTrade(b.dir, b.pair);
    if (!r.clicked) placedKeys.delete(key); // nothing was clicked, so a retry is safe
    if (!r.ok) { setStatus(r.msg, true); beep(); return; }
    trackPair(b);
    setStatus('Placed ' + b.dir + ' on ' + b.pair + ' at ' + fmtTime(Date.now()) +
      (r.unverified ? '. Quotex has not shown it in Trades yet. I did NOT click again, so please check the Trades panel.' : ' (confirmed in Quotex Trades).'));
  } finally {
    firing = false; renderBest(); renderTable();
  }
}

function tradeBtn(pair, dir, big) {
  const isArmed = armed && armed.pair === pair;
  const cls = isArmed ? 'armed' : dir === 'UP' ? 'tup' : 'tdn';
  const label = isArmed ? 'Armed ✕' : (big ? 'Trade ' + dir : dir === 'UP' ? 'Trade ▲' : 'Trade ▼');
  return `<button class="trk ${cls} ${big ? 'big' : ''}" data-trade="${esc(pair)}">${label}</button>`;
}

// ---------- journal ----------
function trackPair(b) {
  if (!b) return;
  const ex = journal.find((j) => j.pair === b.pair && j.entryT === b.entryT && j.interval === cfg.interval);
  if (ex) ex.src = 'taken';
  else journal.unshift({ id: Date.now(), pair: b.pair, dir: b.dir, conf: b.confidence, interval: cfg.interval,
    entryT: b.entryT, expiryT: b.expiryT, result: 'pending', src: 'taken' });
  window.api.setJournal(journal);
  setStatus('Tracking ' + b.pair + ' ' + b.dir + ', result will be recorded after ' + fmtTime(b.expiryT) + '.');
  renderJournal();
}
function logSignal(b) {
  if (journal.some((j) => j.pair === b.pair && j.entryT === b.entryT && j.interval === cfg.interval)) return;
  journal.unshift({ id: Date.now(), pair: b.pair, dir: b.dir, conf: b.confidence, interval: cfg.interval,
    entryT: b.entryT, expiryT: b.expiryT, result: 'pending', src: 'auto' });
  journal = journal.slice(0, 500);
  window.api.setJournal(journal);
}
async function pendingData() {
  const out = {};
  for (const j of journal) {
    if (j.result !== 'pending' || Date.now() < j.expiryT) continue;
    const key = j.pair + '|' + j.interval;
    if (out[key]) continue;
    const d = await window.api.feedGet({ asset: assetOf(j.pair), period: PERIOD[j.interval], webviewId: $('#wv').getWebContentsId() });
    const shift = Math.round(d.offset / 1800000) * 1800000;
    out[key] = parseCandles(d.values).map((c) => ({ ...c, t: c.t - shift }));
  }
  return out;
}
function resolvePending(data) {
  let changed = false;
  for (const j of journal) {
    if (j.result !== 'pending') continue;
    const ms = IV_MS[j.interval];
    if (Date.now() < j.expiryT) continue;
    const cs = data[j.pair + '|' + j.interval] || [];
    const c = cs.find((x) => x.t === j.entryT);
    // The candle is complete once a later candle exists.
    if (c && cs.some((x) => x.t > j.entryT)) {
      j.result = c.c === c.o ? 'draw' : (c.c > c.o) === (j.dir === 'UP') ? 'win' : 'loss';
      changed = true;
    } else if (Date.now() > j.expiryT + 10 * ms) { j.result = 'n/a'; changed = true; }
  }
  if (changed) window.api.setJournal(journal);
}

// ---------- render ----------
function render() { renderBest(); renderTable(); renderJournal(); }

function renderBest() {
  const el = $('#best');
  if (!results.length) { el.innerHTML = ''; return; }
  if (!best) {
    const cand = results.filter((r) => !r.error && !r.stale)
      .map((r) => ({ r, why: whyNot(r) }))
      .sort((a, b) => a.why.length - b.why.length || b.r.confidence - a.r.confidence)[0];
    const msg = cand
      ? `Closest: ${esc(cand.r.pair)} ${cand.r.dir} (score ${cand.r.confidence}%, ${esc(cand.r.setup || 'no confluence')}) was skipped because ${esc(cand.why.join(' and '))}.`
      : 'Nothing to analyse right now.';
    el.innerHTML = `<div class="best wait"><div class="call">No clean setup</div>
      <div>${msg}</div>
      <div class="disclaimer">Skipping trades is part of the edge. Scan again after the next candle closes.</div></div>`;
    return;
  }
  const cls = best.dir === 'UP' ? 'up' : 'down';
  const secs = Math.round(IV_MS[cfg.interval] / 1000);
  el.innerHTML = `<div class="best ${cls}">
    <div class="pair">${esc(best.pair)} ${payTag(best.pair)}</div>
    <div class="call">${best.dir === 'UP' ? '▲ UP' : '▼ DOWN'}</div>
    <div class="bar"><i style="width:${best.confidence}%"></i></div>
    <div class="kv">
      <span>Confidence</span><b>${best.confidence}% (${best.agree} of 3 confirm: EMA, level, wick)</b>
      <span>Setup</span><b>${esc(best.setup || '')}</b>
      <span>Enter at</span><b id="entry-line"></b>
      <span>Exit at</span><b>${secs >= 60 ? secs / 60 + ' min' : secs + ' s'} → ${fmtTime(best.expiryT)}</b>
      <span>Price</span><b>${best.price}</b>
      <span>Market</span><b>${best.regime === 'trend' ? 'Trending' : 'Ranging'}</b>
      <span>${esc(best.htfName)} trend</span><b>${best.htfDir === 0 ? 'unclear' : (best.htfDir > 0) === (best.dir === 'UP') ? 'agrees' : 'against (score reduced)'}</b>
      ${payoutFor(best.pair) ? `<span>Profit if win</span><b>${payoutFor(best.pair)}% (breakeven win rate ${(10000 / (100 + payoutFor(best.pair))).toFixed(1)}%)</b>` : ''}
    </div>
    <table class="votes">${best.votes.map((v) =>
      `<tr><td>${esc(v.name)}</td><td class="${v.v > 0.05 ? 'up-t' : v.v < -0.05 ? 'down-t' : ''}">${v.v > 0.05 ? 'UP' : v.v < -0.05 ? 'DOWN' : 'neutral'}</td><td>${esc(v.note)}</td></tr>`).join('')}</table>
    <div class="actions">${tradeBtn(best.pair, best.dir, true)}</div>
    <div class="disclaimer">Score uses the closed candle only: 9/21 EMA, support/resistance, and wick. The last 10–15 seconds of a live candle are ignored, and a flip in those seconds cancels the call. Not a guarantee.</div>
  </div>`;
  tick();
}

function renderTable() {
  const rows = results.map((r) => {
    if (r.error) return `<tr><td>${esc(r.pair)}</td><td colspan="4"><span class="tag">${esc(r.error)}</span></td></tr>`;
    const c = r.dir === 'UP' ? 'up-t' : 'down-t';
    const times = r.stale ? 'Market closed, no times'
      : `Entry ${fmtTime(r.entryT)} → Exit ${fmtTime(r.expiryT)}`;
    return `<tr class="${best && best.pair === r.pair ? 'hl' : ''}" data-entry="${r.stale ? 0 : r.entryT}">
      <td><b>${esc(r.pair)}</b>${payTag(r.pair)}<div class="times">${times}</div></td>
      <td class="${c}">${r.dir === 'UP' ? '▲ UP' : '▼ DOWN'}</td>
      <td>${r.confidence}%</td>
      <td>${r.stale ? '<span class="tag stale">closed</span>' : r.agree + '/' + r.votes.length}</td>
      <td>${r.stale ? '' : tradeBtn(r.pair, r.dir, false)}</td></tr>`;
  }).join('');
  $('#table').innerHTML = results.length
    ? `<table class="pairs"><thead><tr><th>Pair (profit %)</th><th>Lean</th><th>Score</th><th>Agree</th><th></th></tr></thead><tbody>${rows}</tbody></table>` : '';
}

function edgeVerdict(done, wins) {
  const pays = Object.values(cfg.payoutCache || {}).map((c) => c.v).sort((a, b) => a - b);
  const pay = pays.length ? pays[Math.floor(pays.length / 2)] : minPay();
  const be = breakevenPct(pay);
  if (done.length < 30) return `<p class="note"><b>Edge check:</b> ${done.length} of 30 resolved signals so far. At ${pay}% profit you need ${be.toFixed(1)}% wins just to break even. Not enough data to say anything yet.</p>`;
  const [lo, hi] = wilson(wins, done.length).map((x) => x * 100);
  const v = lo > be ? 'Edge looks real so far (even the low end beats break-even).'
    : hi < be ? 'LOSING: even the best case is below break-even. Do not trade real money.'
    : 'NOT PROVEN: the true win rate could be on either side of break-even. Keep collecting results.';
  return `<p class="note"><b>Edge check:</b> win rate ${(wins / done.length * 100).toFixed(0)}%, 95% range ${lo.toFixed(0)}% to ${hi.toFixed(0)}%, break-even ${be.toFixed(1)}% at ${pay}% profit. ${v}</p>`;
}
function renderJournal() {
  $('#jcount').textContent = journal.length ? `(${journal.length})` : '';
  const done = journal.filter((j) => j.result === 'win' || j.result === 'loss');
  const wins = done.filter((j) => j.result === 'win').length;
  $('#stats').innerHTML = `<div class="stat-grid">
    <div><b>${done.length ? Math.round((wins / done.length) * 100) + '%' : '–'}</b><span>win rate</span></div>
    <div><b>${wins}</b><span>wins</span></div>
    <div><b>${done.length - wins}</b><span>losses</span></div>
    <div><b>${journal.filter((j) => j.result === 'pending').length}</b><span>pending</span></div></div>
    ${edgeVerdict(done, wins)}
    <p class="note">Results use the candle open and close of the Quotex chart feed. Your actual entry price can differ slightly. Aim for 200+ resolved signals above 55% before risking real money.</p>`;
  $('#jlist').innerHTML = journal.length ? journal.map((j) =>
    `<div class="jrow"><small>${fmtDT(j.entryT)}</small>
     <div>${esc(j.pair)} <b class="${j.dir === 'UP' ? 'up-t' : 'down-t'}">${j.dir}</b> <small>${j.interval}, ${j.conf}%</small><span class="src">${j.src === 'taken' ? 'taken' : 'auto'}</span></div>
     <span class="${j.result === 'n/a' ? 'pending' : j.result}">${j.result}</span></div>`).join('')
    : '<p class="note">Signals the scanner calls will be logged here and checked automatically.</p>';
}

// 1-second ticker: entry timing
function tick() {
  const lateAfter = IV_MS[cfg.interval] * 0.25;
  document.querySelectorAll('table.pairs tr[data-entry]').forEach((tr) => {
    const e = +tr.dataset.entry;
    tr.classList.toggle('late', e > 0 && Date.now() - e > lateAfter);
  });
  const el = $('#entry-line');
  if (!el || !best) return;
  const ms = IV_MS[cfg.interval];
  const age = Math.round((Date.now() - best.entryT) / 1000);
  if (age < 0) el.textContent = fmtTime(best.entryT) + ' (in ' + Math.floor(-age / 60) + ':' + String(-age % 60).padStart(2, '0') + ')';
  else if (age <= ms / 1000 * 0.25) el.textContent = 'now (candle opened ' + age + 's ago)';
  else el.textContent = 'window passed (' + fmtTime(best.entryT) + ')';
}
setInterval(tick, 1000);

// ---------- auto scan aligned to candle close ----------
function scheduleAuto() {
  clearTimeout(autoTimer);
  if (!cfg.autoScan) return;
  const ms = IV_MS[cfg.interval];
  const lead = Math.min(cfg.leadSec || 60, ms / 1000) * 1000;
  const pad = lead >= ms ? 3000 : 0; // let the previous candle finalize on the data feed
  let B = (Math.floor(Date.now() / ms) + 1) * ms;
  let S = B - lead + pad;
  while (S <= Date.now() + 500) { B += ms; S += ms; }
  autoTimer = setTimeout(async () => { await runScan(); scheduleAuto(); }, S - Date.now());
  setStatus((lastScanMsg ? lastScanMsg + ' ' : '') + 'Next scan ' + fmtTime(S) + ' for entry at ' + fmtTime(B) + '.');
}

// ---------- settings & wiring ----------
async function saveCfg() { await window.api.setCfg(cfg); }

async function init() {
  cfg = await window.api.getCfg();
  journal = await window.api.getJournal();
  if (cfg.cfgVer !== 5 && cfg.cfgVer !== 6) {
    const prev = cfg.cfgVer;
    cfg.cfgVer = 5; cfg.minConfidence = 55; cfg.minAgree = 4; cfg.leadSec = cfg.leadSec || 60;
    cfg.maxLossStreak = 3; cfg.maxTradesDay = 12;
    if (prev !== 4) { cfg.minPayout = 60; cfg.payoutCache = {}; }
    saveCfg();
  }
  if (cfg.cfgVer !== 6) { // chart-feed version: 80% minimum profit, old Twelve Data settings dropped
    cfg.cfgVer = 6; cfg.minPayout = MIN_PAYOUT; cfg.payoutCache = {};
    delete cfg.apiKey; delete cfg.pairs; delete cfg.payouts;
    saveCfg();
  }
  document.addEventListener('click', (e) => { const t = e.target.closest('[data-trade]'); if (t) placeTrade(t.dataset.trade); });
  $('#tf').value = cfg.interval; $('#auto').checked = cfg.autoScan;
  render();

  $('#scan').onclick = runScan;
  $('#tf').onchange = (e) => { cfg.interval = e.target.value; results = []; best = null; saveCfg(); render(); scheduleAuto(); };
  $('#auto').onchange = (e) => { cfg.autoScan = e.target.checked; saveCfg(); scheduleAuto(); if (!cfg.autoScan) setStatus('Auto-scan off.'); };

  $('#tabs').onclick = (e) => {
    const t = e.target.dataset.tab; if (!t) return;
    document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('on', b === e.target));
    $('#tab-setups').hidden = t !== 'setups'; $('#tab-journal').hidden = t !== 'journal';
  };
  $('#clear-journal').onclick = () => { if (confirm('Delete all journal entries?')) { journal = []; window.api.setJournal(journal); renderJournal(); } };

  const dlg = $('#settings');
  $('#open-settings').onclick = () => {
    $('#s-conf').value = cfg.minConfidence; $('#s-lead').value = cfg.leadSec || 60; $('#s-minpay').value = minPay(); $('#s-streak').value = cfg.maxLossStreak || 3; $('#s-maxday').value = cfg.maxTradesDay || 12;
    dlg.showModal();
  };
  dlg.addEventListener('close', () => {
    if (dlg.returnValue !== 'save') return;
    cfg.maxLossStreak = Math.min(10, Math.max(1, +$('#s-streak').value || 3));
    cfg.maxTradesDay = Math.min(100, Math.max(1, +$('#s-maxday').value || 12));
    cfg.minPayout = Math.min(95, Math.max(MIN_PAYOUT, +$('#s-minpay').value || MIN_PAYOUT));
    cfg.leadSec = Math.min(900, Math.max(15, +$('#s-lead').value || 60));
    cfg.minConfidence = Math.min(95, Math.max(30, +$("#s-conf").value || 50));
    saveCfg(); results = []; best = null; render();
  });

  const wv = $('#wv');
  $('#b-back').onclick = () => wv.canGoBack() && wv.goBack();
  $('#b-reload').onclick = () => wv.reload();

  $('#feed-log').onclick = async () => { const p = await window.api.feedLog(); $('#settings').close(); setStatus('Feed log saved: ' + p); };

  scheduleAuto();
  setInterval(watchChart, 2000);
  // Refresh the profit % shown next to every pair every 5 s, straight from the Quotex page.
  setInterval(async () => {
    await readPayouts();
    if (!results.length || firing || busy) return;
    if (best && whyNot(best).length) best = null; // payout dropped or trading paused: withdraw the call
    renderBest(); renderTable();
  }, 5000);
}
init();
