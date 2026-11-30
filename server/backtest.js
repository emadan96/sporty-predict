// Walk-forward backtest: every prediction only uses data available before kick-off.
// Usage: node server/backtest.js [numMatches=1500]
// Also simulates flat-stake profit on the value bets the app shows (see bottom).
import { Store } from './store.js';
import { Predictor, valueBets, LEGACY_VALUE_RULES } from './model/predict.js';
import { devig } from './model/poisson.js';
import { marketInputs } from './model/market.js';
import { MAIN_LEAGUES } from './config.js';

const N = Number(process.argv[2] || 1500);
const store = await new Store().load();
const predictor = new Predictor(store);
const sample = store.playedAll.filter((m) => MAIN_LEAGUES[m.league] && m.ht && m.odds?.x12 && m.odds?.ou25).slice(-N);

const ll = (p) => -Math.log(Math.max(p, 1e-9));
const acc = {};
const add = (k, v) => { acc[k] = acc[k] || { s: 0, n: 0 }; acc[k].s += v; acc[k].n++; };
const bins = Array.from({ length: 10 }, () => ({ p: 0, y: 0, n: 0 }));

const t0 = Date.now();
for (const m of sample) {
  const p = predictor.predict(m);
  const [h, a] = m.ft, [hh, ha] = m.ht;
  const res = h > a ? 'home' : h === a ? 'draw' : 'away';
  const resHt = hh > ha ? 'home' : hh === ha ? 'draw' : 'away';
  const mk = marketInputs(m);
  const mp = { home: mk.x12.p[0], draw: mk.x12.p[1], away: mk.x12.p[2] };
  add('1X2 logloss · modello', ll(p.ft.x12[res]));
  add('1X2 logloss · solo quote', ll(mp[res]));
  const o = h + a > 2.5 ? 1 : 0;
  add('O2.5 Brier · modello', (p.ft.over[2.5] - o) ** 2);
  if (mk.ou?.line === 2.5) add('O2.5 Brier · solo quote', (mk.ou.p[0] - o) ** 2);
  add('GG Brier · modello', (p.ft.btts.yes - (h > 0 && a > 0 ? 1 : 0)) ** 2);
  add('PT 1X2 logloss · modello', ll(p.ht.x12[resHt]));
  add('PT O0.5 Brier · modello', (p.ht.over[0.5] - (hh + ha > 0 ? 1 : 0)) ** 2);
  add('Esatto: top-1 centrato', p.ft.exact[0].score === `${h}-${a}` ? 1 : 0);
  add('Esatto: nei top-3', p.ft.exact.slice(0, 3).some((e) => e.score === `${h}-${a}`) ? 1 : 0);
  add('Esatto PT: top-1 centrato', p.ht.exact[0].score === `${hh}-${ha}` ? 1 : 0);
  const mg = p.ft.multigol.find((x) => x.range === '2-4');
  add('Multigol 2-4: prob. media', mg.p);
  add('Multigol 2-4: frequenza reale', h + a >= 2 && h + a <= 4 ? 1 : 0);
  const b = Math.min(9, Math.floor(p.ft.over[2.5] * 10));
  bins[b].p += p.ft.over[2.5]; bins[b].y += o; bins[b].n++;
}

console.log(`Backtest su ${sample.length} partite (${sample[0].date} → ${sample.at(-1).date}) in ${((Date.now() - t0) / 1000).toFixed(1)}s\n`);
for (const [k, v] of Object.entries(acc)) console.log(`${k.padEnd(34)} ${(v.s / v.n).toFixed(4)}`);
console.log('\nCalibrazione Over 2.5 (prob. prevista → frequenza reale):');
for (const b of bins) if (b.n >= 20) console.log(`  ${(b.p / b.n * 100).toFixed(1).padStart(5)}% → ${(b.y / b.n * 100).toFixed(1).padStart(5)}%  (n=${b.n})`);

// ---------------------------------------------------------------- value bets: profit simulation
// Flat stake of 1 unit on every value bet (best book per selection).
// A: the old rules (incl. "Quota max", the best price across all books, which no single bookmaker offers;
//    Betfair Exchange without commission). B: the rules the app uses now (VALUE_RULES).
// Results on 1500 matches are noisy: compare on more, e.g. `node server/backtest.js 10000`.
const BFE_COMMISSION = 0.05;

/** Profit of a 1-unit stake. Asian quarter lines are split in two half stakes. */
function settle(v, m, p, commission) {
  const [h, a] = m.ft;
  const win = (x) => (v.odds - 1) * x * (v.book === 'Betfair Exchange' ? 1 - commission : 1);
  const asian = (diff, parts) => parts.reduce((s, part) => {
    const d = diff + part;
    return s + (d > 1e-9 ? win(1 / parts.length) : d < -1e-9 ? -1 / parts.length : 0);
  }, 0);
  const split = (line) => (Math.abs((line * 4) % 2) === 1 ? [line - 0.25, line + 0.25] : [line]);
  switch (v.market) {
    case '1X2': {
      const r = h > a ? '1' : h === a ? 'X' : '2';
      return r === v.selection ? win(1) : -1;
    }
    case 'U/O 2.5': return (h + a > 2.5) === (v.selection === 'Over') ? win(1) : -1;
    case 'Goal/No Goal': return (h > 0 && a > 0) === (v.selection === 'Goal') ? win(1) : -1;
    case 'Handicap asiatico': {
      const L = p.ah.line;
      return v.selection.startsWith('Casa') ? asian(h - a, split(L)) : asian(a - h, split(-L));
    }
    default: {
      if (!v.market.startsWith('Total asiatico')) return null;
      const L = p.totalLine.line;
      return v.selection === 'Over' ? asian(h + a, split(-L)) : asian(-(h + a), split(L));
    }
  }
}

/** Closing-line value for 1X2 / O-U 2.5: price taken vs de-vigged closing average. */
function clv(v, m) {
  const pick = (g, idx) => {
    const c = g?.avg || g?.b365;
    const q = c && devig(c);
    return q ? v.odds * q[idx] - 1 : null;
  };
  if (v.market === '1X2') return pick(m.odds.x12c, { 1: 0, X: 1, 2: 2 }[v.selection]);
  if (v.market === 'U/O 2.5') return pick(m.odds.ou25c, v.selection === 'Over' ? 0 : 1);
  return null;
}

function simulate(label, getBets, commission) {
  const all = [];
  for (const m of sample) {
    const p = predictor.predict(m);
    for (const v of getBets(m, p)) {
      const profit = settle(v, m, p, commission);
      if (profit === null) continue;
      all.push({ ...v, profit, clv: clv(v, m) });
    }
  }
  const stats = (rows) => {
    const n = rows.length;
    if (!n) return null;
    const s = rows.reduce((t, r) => t + r.profit, 0);
    const mean = s / n;
    const sd = Math.sqrt(rows.reduce((t, r) => t + (r.profit - mean) ** 2, 0) / Math.max(1, n - 1));
    const c = rows.filter((r) => r.clv !== null);
    return {
      n, profit: s, roi: mean, se: sd / Math.sqrt(n),
      hit: rows.filter((r) => r.profit > 0).length / n,
      odds: rows.reduce((t, r) => t + r.odds, 0) / n,
      clv: c.length ? c.reduce((t, r) => t + r.clv, 0) / c.length : null, nClv: c.length,
    };
  };
  const pct = (x) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%`;
  const line = (name, s) => s && console.log(
    `  ${name.padEnd(24)} ${String(s.n).padStart(5)}  ${s.profit.toFixed(1).padStart(7)}u  ROI ${pct(s.roi).padStart(7)} ±${(s.se * 100).toFixed(1).padStart(4)}%`
    + `  vinte ${(s.hit * 100).toFixed(0).padStart(2)}%  quota ${s.odds.toFixed(2)}`
    + (s.clv !== null ? `  CLV ${pct(s.clv)} (n=${s.nClv})` : ''),
  );
  const group = (key) => {
    const g = new Map();
    for (const r of all) { const k = key(r); if (!g.has(k)) g.set(k, []); g.get(k).push(r); }
    return [...g].sort((x, y) => y[1].length - x[1].length);
  };

  console.log(`\n${label}`);
  console.log(`  ${''.padEnd(24)} ${'giocate'.padStart(5)} ${'utile'.padStart(8)}`);
  line('TOTALE', stats(all));
  console.log('  per mercato:');
  for (const [k, rows] of group((r) => r.market.replace(/ [-\d.]+$/, ''))) line(k, stats(rows));
  console.log('  per vantaggio stimato:');
  const bucket = (e) => (e < 0.05 ? '3-5%' : e < 0.10 ? '5-10%' : e < 0.20 ? '10-20%' : '>20%');
  for (const b of ['3-5%', '5-10%', '10-20%', '>20%']) line(b, stats(all.filter((r) => bucket(r.edge) === b)));
  console.log('  per bookmaker:');
  for (const [k, rows] of group((r) => r.book)) if (rows.length >= 20) line(k, stats(rows));
}

console.log('\n================ Simulazione value bet (1 unità a giocata) ================');
console.log('ROI ± errore standard: se lo zero è entro ~2 errori standard, il risultato non è distinguibile dal caso.');
console.log('CLV = vantaggio della quota presa rispetto alla quota di chiusura (media, senza margine): > 0 è il segnale più affidabile.');
simulate('A) Regole precedenti (inclusa "Quota max", Betfair Exchange senza commissione)',
  (m, p) => valueBets(m, p.ft, p.ah, p.totalLine, null, LEGACY_VALUE_RULES), 0);
simulate('B) Regole attuali dell\'app (VALUE_RULES)', (m, p) => p.value, BFE_COMMISSION);
