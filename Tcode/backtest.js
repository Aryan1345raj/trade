// Backtest: replays the scanner's exact analysis on past candles and reports whether it beats break-even.
// Usage:  node backtest.js YOUR_TWELVE_DATA_KEY [payout%=64] [pages=4]
// Each page = up to 5000 one-minute candles (about 3.5 trading days) = 1 credit per pair.
const { analyze, IV_MS } = require('./analysis.js');
const PAIRS = ['EUR/USD', 'GBP/USD', 'USD/JPY', 'AUD/USD', 'USD/CAD', 'USD/CHF', 'EUR/JPY'];
const INTERVAL = '1min', MS = IV_MS[INTERVAL], WIN = 360;

function wilsonLow(w, n, z = 1.96) {
  if (!n) return 0;
  const p = w / n, d = 1 + z * z / n, c = p + z * z / (2 * n), m = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n));
  return (c - m) / d;
}

// rawByPair: { 'EUR/USD': [ {datetime, open, high, low, close}, ... ] } any order
function collect(rawByPair) {
  const recs = [];
  for (const [pair, raw] of Object.entries(rawByPair)) {
    const asc = raw.map((v) => ({ v, t: Date.parse(v.datetime.replace(' ', 'T') + 'Z') })).sort((a, b) => a.t - b.t);
    const byT = new Map(asc.map((x) => [x.t, x.v]));
    for (let k = WIN; k < asc.length - 4; k++) {
      const now = asc[k].t + MS + 3000;                 // scan 3 s after candle k closes (same as the app)
      if (asc[k].t - asc[k - WIN + 1].t > (WIN + 120) * MS) continue; // window spans a long gap (weekend)
      const r = analyze(pair, asc.slice(k - WIN + 1, k + 1).map((x) => x.v), INTERVAL, now);
      if (r.error || r.stale) continue;
      const e = byT.get(r.entryT);                      // the candle the trade would actually run on
      if (!e || +e.close === +e.open) continue;         // missing candle or draw
      recs.push({ pair, t: now, conf: r.confidence, agree: r.agree, htf: !r.htfAgainst, vol: r.volOk,
        confirm: !!r.confirmOk,
        win: (+e.close > +e.open) === (r.dir === 'UP') });
    }
  }
  return recs.sort((a, b) => a.t - b.t);
}

function stats(rs, payout) {
  const n = rs.length, w = rs.filter((x) => x.win).length, wr = n ? w / n : 0;
  return { n, wr, low: wilsonLow(w, n), ev: wr * payout / 100 - (1 - wr) };   // ev per 1 unit staked
}
const fmt = (s) => `${String(s.n).padStart(5)} trades  win ${(s.wr * 100).toFixed(1)}%  (95% low ${(s.low * 100).toFixed(1)}%)  EV/unit ${s.ev >= 0 ? '+' : ''}${s.ev.toFixed(3)}`;

function report(recs, payout) {
  const be = 100 / (100 + payout);
  console.log(`\nSamples: ${recs.length} raw signals. Payout ${payout}% => break-even win rate ${(be * 100).toFixed(1)}%`);
  console.log('Every signal, no filters: ' + fmt(stats(recs, payout)));
  console.log('EMA + level + wick confirmed: ' + fmt(stats(recs.filter((x) => x.confirm), payout)));
  const combos = [];
  for (const conf of [45, 50, 55, 60, 65, 70]) for (const agree of [3, 4, 5, 6])
    for (const htf of [false, true]) for (const vol of [false, true])
      combos.push({ conf, agree, htf, vol });
  const pass = (c) => (x) => x.conf >= c.conf && x.agree >= c.agree && (!c.htf || x.htf) && (!c.vol || x.vol);
  const cut = Math.floor(recs.length * 0.6), train = recs.slice(0, cut), test = recs.slice(cut);
  console.log(`\nSettings are chosen on the first 60% of the data (${train.length}) and judged on the last 40% (${test.length}), which the choice never saw.`);
  const ranked = combos.map((c) => ({ c, s: stats(train.filter(pass(c)), payout) })).filter((x) => x.s.n >= 40)
    .sort((a, b) => b.s.low - a.s.low).slice(0, 5);
  if (!ranked.length) { console.log('Not enough trades for any setting. Fetch more pages.'); return; }
  for (const { c, s } of ranked) {
    const t = stats(test.filter(pass(c)), payout);
    console.log(`conf>=${c.conf} agree>=${c.agree} htf=${c.htf ? 'on ' : 'off'} vol=${c.vol ? 'on ' : 'off'}`);
    console.log('   train: ' + fmt(s)); console.log('   TEST : ' + fmt(t));
  }
  const best = ranked[0], t = stats(test.filter(pass(best.c)), payout);
  console.log('\nVerdict on unseen data: ' + (t.n < 40 ? 'too few trades to judge.' : t.low > be ? 'edge holds up (even the low end beats break-even).'
    : t.wr > be ? 'above break-even but NOT statistically proven. Do not risk real money yet.'
    : 'NO EDGE: below break-even on unseen data. Do not trade real money with this.'));
}

async function fetchPair(pair, key, pages) {
  let all = [], end = '';
  for (let p = 0; p < pages; p++) {
    const url = `https://api.twelvedata.com/time_series?symbol=${encodeURIComponent(pair)}&interval=${INTERVAL}&outputsize=5000&timezone=UTC&apikey=${key}` + (end ? '&end_date=' + encodeURIComponent(end) : '');
    const j = await (await fetch(url)).json();
    if (j.status === 'error' || !j.values || !j.values.length) { if (j.message) console.log('  ' + pair + ': ' + j.message); break; }
    all = all.concat(j.values);
    end = j.values[j.values.length - 1].datetime;       // oldest candle of this page
    if (j.values.length < 5000) break;
    await new Promise((r) => setTimeout(r, 8000));      // stay inside 8 credits / minute
  }
  return all;
}

module.exports = { collect, report };
if (require.main === module) (async () => {
  const [key, pay = '64', pg = '4'] = process.argv.slice(2);
  if (!key) { console.log('Usage: node backtest.js YOUR_KEY [payout=64] [pages=4]'); return; }
  const raw = {};
  for (const p of PAIRS) { process.stdout.write('Downloading ' + p + ' … '); raw[p] = await fetchPair(p, key, +pg); console.log(raw[p].length + ' candles'); await new Promise((r) => setTimeout(r, 8000)); }
  report(collect(raw), +pay);
})();
