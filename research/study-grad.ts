// Event study: where does the money come from in the dev replay?
// Per-coin: graduation, max price multiple from launch, max rq, trade count,
// and the multiple available to entries at several early trigger points.
import { loadDataset } from './sim.ts';

const KIT = '/home/hatch/workspace/makefun/kit-sprint-v2/kit/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e-kit';
const L = 1e9;

const ds = loadDataset(KIT);
interface Coin {
  mint: string; created: number; p0: number; trades: { slot: number; buy: boolean; sol: number; user: string; price: number; rq: number }[];
  complete: number; creator: string;
}
const coins = new Map<string, Coin>();
for (const e of ds.events) {
  if (e.event === 'CreateEvent') coins.set(e.mint, { mint: e.mint, created: e.slot, p0: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves), trades: [], complete: -1, creator: e.creator });
  else if (e.event === 'TradeEvent') {
    const c = coins.get(e.mint); if (!c) continue;
    c.trades.push({ slot: e.slot, buy: e.is_buy, sol: Number(e.sol_amount) / L, user: e.user, price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves), rq: Number(e.real_quote_reserves) / L });
  } else if (e.event === 'CompleteEvent') { const c = coins.get(e.mint); if (c) c.complete = e.slot; }
}
console.log(`coins ${coins.size} events ${ds.events.length}`);
let grads = 0;
const maxMult: number[] = [];
const maxRq: number[] = [];
for (const c of coins.values()) {
  if (c.trades.length === 0) continue;
  if (c.complete > 0) grads++;
  let mx = 0, mr = 0;
  for (const t of c.trades) { mx = Math.max(mx, t.price / c.p0); mr = Math.max(mr, t.rq); }
  maxMult.push(mx); maxRq.push(mr);
}
maxMult.sort((a, b) => a - b); maxRq.sort((a, b) => a - b);
const pct = (a: number[], p: number) => a[Math.min(a.length - 1, Math.floor(p * a.length))]!;
console.log(`graduated ${grads} (${(100 * grads / coins.size).toFixed(1)}%)`);
console.log(`maxMult p50 ${pct(maxMult, .5).toFixed(2)} p75 ${pct(maxMult, .75).toFixed(2)} p90 ${pct(maxMult, .9).toFixed(2)} p95 ${pct(maxMult, .95).toFixed(2)} p99 ${pct(maxMult, .99).toFixed(2)} max ${maxMult[maxMult.length - 1]!.toFixed(1)}`);
console.log(`maxRq p50 ${pct(maxRq, .5).toFixed(2)} p90 ${pct(maxRq, .9).toFixed(2)} p95 ${pct(maxRq, .95).toFixed(2)} p99 ${pct(maxRq, .99).toFixed(2)} max ${maxRq[maxRq.length - 1]!.toFixed(1)}`);
for (const th of [2, 3, 5, 10, 20]) console.log(`coins ever >=${th}x from launch: ${maxMult.filter(x => x >= th).length}`);

// Entry study: trigger = first moment age<=90 slots, rq>=1.0, buyers(last 30 slots)>=3, net30>0.3
// Outcome: max multiple from entry price afterwards; multiple at +300 slots (or end); graduated after entry?
interface Out { maxM: number; endM: number; grad: boolean; entryRq: number; age: number; }
const outs: Out[] = [];
for (const c of coins.values()) {
  const trs = c.trades; if (trs.length < 6) continue;
  for (let i = 2; i < trs.length; i++) {
    const t = trs[i]!;
    const age = t.slot - c.created;
    if (age > 90 || t.rq < 1.0) continue;
    // features over last 30 slots
    let net = 0; const buyers = new Set<string>();
    for (let j = i; j >= 0 && trs[j]!.slot > t.slot - 30; j--) { net += trs[j]!.buy ? trs[j]!.sol : -trs[j]!.sol; if (trs[j]!.buy) buyers.add(trs[j]!.user); }
    if (buyers.size < 3 || net < 0.3) continue;
    // entry fills ~2 slots later: use price at first trade >= slot+2
    let ei = i; while (ei < trs.length && trs[ei]!.slot < t.slot + 2) ei++;
    if (ei >= trs.length) break;
    const ep = trs[ei]!.price;
    let maxM = 0; let endM = 0;
    for (let j = ei; j < trs.length; j++) { const m = trs[j]!.price / ep; if (m > maxM) maxM = m; if (trs[j]!.slot <= t.slot + 600) endM = m; }
    outs.push({ maxM, endM, grad: c.complete > t.slot, entryRq: t.rq, age });
    break;
  }
}
console.log(`\ntrigger entries: ${outs.length}`);
const mm = outs.map(o => o.maxM).sort((a, b) => a - b);
const em = outs.map(o => o.endM).sort((a, b) => a - b);
console.log(`maxM after entry: p25 ${pct(mm, .25).toFixed(2)} p50 ${pct(mm, .5).toFixed(2)} p75 ${pct(mm, .75).toFixed(2)} p90 ${pct(mm, .9).toFixed(2)} p95 ${pct(mm, .95).toFixed(2)} max ${mm[mm.length - 1]!.toFixed(1)}`);
console.log(`endM(+600 slots): p25 ${pct(em, .25).toFixed(2)} p50 ${pct(em, .5).toFixed(2)} p75 ${pct(em, .75).toFixed(2)} p90 ${pct(em, .9).toFixed(2)}`);
console.log(`graduated after trigger: ${outs.filter(o => o.grad).length} (${(100 * outs.filter(o => o.grad).length / outs.length).toFixed(1)}%)`);
console.log(`maxM>=3: ${outs.filter(o => o.maxM >= 3).length}, >=5: ${outs.filter(o => o.maxM >= 5).length}, >=10: ${outs.filter(o => o.maxM >= 10).length}`);
console.log(`maxM<1.2 (dead): ${outs.filter(o => o.maxM < 1.2).length}`);
// EV sketch: stake 1 unit, exit at min(maxM capped by trail) approx: use exit = maxM>=2 ? 0.6*maxM : endM... rough
let evTrail = 0;
for (const o of outs) { const ex = o.maxM >= 1.5 ? Math.max(0.85, o.maxM * 0.7) : Math.min(o.endM, 1.0); evTrail += ex - 1 - 0.025; }
console.log(`rough trail-exit EV per unit stake: ${(evTrail / outs.length).toFixed(3)}`);
