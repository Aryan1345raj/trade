const { analyze } = require('./analysis.js');

function pack(rows) {
  let t = Date.UTC(2026, 0, 5, 8, 0, 0);
  return rows.map(([o, h, l, c]) => {
    const datetime = new Date(t).toISOString().replace('T', ' ').slice(0, 19);
    t += 60000;
    return { datetime, open: o, high: h, low: l, close: c };
  });
}
function at(values, extraMs) {
  const lastT = Date.parse(values[values.length - 1].datetime.replace(' ', 'T') + 'Z');
  return lastT + 60000 + extraMs;
}
function show(label, rows, extraMs = 3000) {
  const values = pack(rows);
  const r = analyze('EUR/USD', values, '1min', at(values, extraMs));
  console.log('\n' + label);
  console.log(JSON.stringify({
    dir: r.dir, conf: r.confidence, ok: r.confirmOk, why: r.confirmWhy,
    setup: r.setup, late: r.lateFlip, regime: r.regime, err: r.error,
    votes: (r.votes || []).map((v) => v.name + ' ' + v.v.toFixed(2) + ' ' + v.note)
  }, null, 2));
}

function baseUp() {
  const rows = [];
  let p = 1.08;
  for (let i = 0; i < 78; i++) {
    const dip = i % 14 === 10;
    const o = p;
    const c = +(dip ? p - 0.0009 : p + 0.0005).toFixed(5);
    const h = +(Math.max(o, c) + 0.00018).toFixed(5);
    const l = +(Math.min(o, c) - (dip ? 0.0004 : 0.0001)).toFixed(5);
    rows.push([o, h, l, c]);
    p = c;
  }
  return { rows, p };
}

// 1. Lower wick at a dip, then a green confirmation candle. Should CALL.
{
  const { rows, p } = baseUp();
  const o = p, h = +(p + 0.0002).toFixed(5), l = +(p - 0.0016).toFixed(5), c = +(p + 0.00005).toFixed(5);
  rows.push([o, h, l, c]);
  const o2 = c, c2 = +(c + 0.0007).toFixed(5), h2 = +(c2 + 0.00008).toFixed(5), l2 = +(o2 - 0.00008).toFixed(5);
  rows.push([o2, h2, l2, c2]);
  show('CONFIRMED lower wick then green', rows);
}

// 2. Same pin as the last candle, no confirmation yet. Should wait.
{
  const { rows, p } = baseUp();
  const o = p, h = +(p + 0.0002).toFixed(5), l = +(p - 0.0016).toFixed(5), c = +(p + 0.00005).toFixed(5);
  rows.push([o, h, l, c]);
  show('PIN just closed, no next candle', rows);
}

// 3. Pin then the next candle closes down hard. Should NOT call up.
{
  const { rows, p } = baseUp();
  const o = p, h = +(p + 0.0002).toFixed(5), l = +(p - 0.0016).toFixed(5), c = +(p + 0.00005).toFixed(5);
  rows.push([o, h, l, c]);
  const o2 = c, c2 = +(l + 0.0002).toFixed(5), h2 = +(o2 + 0.0001).toFixed(5), l2 = +(c2 - 0.0001).toFixed(5);
  rows.push([o2, h2, l2, c2]);
  show('PIN then opposite candle', rows);
}

// 4. Strong green continuation in the uptrend, small wick. Should CALL.
{
  const { rows, p } = baseUp();
  const o = p, c = +(p + 0.0011).toFixed(5), h = +(c + 0.00008).toFixed(5), l = +(o - 0.00008).toFixed(5);
  rows.push([o, h, l, c]);
  show('STRONG green continuation', rows);
}

// 5. Doji / both wicks. Should skip.
{
  const { rows, p } = baseUp();
  const o = p, h = +(p + 0.001).toFixed(5), l = +(p - 0.001).toFixed(5), c = +(p + 0.00005).toFixed(5);
  rows.push([o, h, l, c]);
  show('BOTH wicks indecision', rows);
}

// 6. Chop, no trend. Should not confirm.
{
  const rows = [];
  let p = 1.1;
  for (let i = 0; i < 80; i++) {
    const o = p;
    const c = +(p + (i % 2 ? 0.00015 : -0.00015)).toFixed(5);
    const h = +(Math.max(o, c) + 0.0002).toFixed(5);
    const l = +(Math.min(o, c) - 0.0002).toFixed(5);
    rows.push([o, h, l, c]);
    p = c;
  }
  show('CHOP no structure', rows);
}

// 7b. Range: wick through a repeated low, close back inside, then a green hold.
{
  const rows = [];
  let p = 1.1;
  for (let i = 0; i < 76; i++) {
    const o = p;
    const wave = Math.sin(i / 3) * 0.0012;
    const c = +(1.1 + wave).toFixed(5);
    const h = +(Math.max(o, c) + 0.00025).toFixed(5);
    const l = +(Math.min(o, c) - 0.00025).toFixed(5);
    rows.push([o, h, l, c]);
    p = c;
  }
  const floor = 1.1 - 0.0012 - 0.00025;
  const o = p, l = +(floor - 0.0008).toFixed(5), c = +(floor + 0.00045).toFixed(5), h = +(Math.max(o, c) + 0.0001).toFixed(5);
  rows.push([+o.toFixed(5), h, l, c]);
  const o2 = c, c2 = +(c + 0.00055).toFixed(5), h2 = +(c2 + 0.00006).toFixed(5), l2 = +(o2 - 0.00006).toFixed(5);
  rows.push([o2, h2, l2, c2]);
  show('SUPPORT sweep then green hold', rows);
}

// 7. Late flip: confirmed setup, then live candle in last 15s turns down.
{
  const { rows, p } = baseUp();
  const o = p, c = +(p + 0.0011).toFixed(5), h = +(c + 0.00008).toFixed(5), l = +(o - 0.00008).toFixed(5);
  rows.push([o, h, l, c]);
  const values = pack(rows);
  const openT = Date.parse(values[values.length - 1].datetime.replace(' ', 'T') + 'Z') + 60000;
  values.push({
    datetime: new Date(openT).toISOString().replace('T', ' ').slice(0, 19),
    open: c, high: +(c + 0.0004).toFixed(5), low: +(c - 0.0009).toFixed(5), close: +(c - 0.0007).toFixed(5)
  });
  const r = analyze('EUR/USD', values, '1min', openT + 50000);
  console.log('\nLATE FLIP last 10s');
  console.log(JSON.stringify({ dir: r.dir, conf: r.confidence, ok: r.confirmOk, why: r.confirmWhy, late: r.lateFlip, setup: r.setup }, null, 2));
}
