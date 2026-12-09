// Graduation-approach study: for coins first reaching rq>=X, P(graduate), price mult to peak/completion.
// Slot-zero study: outcomes by devBuy band + early external buyers.
import { loadDataset } from './sim.ts';
const KIT = '/home/hatch/workspace/makefun/kit-sprint-v2/kit/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e-kit';
const L = 1e9;
const ds = loadDataset(KIT);
interface Tr { slot: number; buy: boolean; sol: number; user: string; price: number; rq: number; }
interface Coin { created: number; creator: string; p0: number; trades: Tr[]; complete: number; }
const coins = new Map<string, Coin>();
const creatorCoins = new Map<string, number>();
for (const e of ds.events) {
  if (e.event === 'CreateEvent') { coins.set(e.mint, { created: e.slot, creator: e.creator, p0: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves), trades: [], complete: -1 }); creatorCoins.set(e.creator, (creatorCoins.get(e.creator) ?? 0) + 1); }
  else if (e.event === 'TradeEvent') { const c = coins.get(e.mint); if (c) c.trades.push({ slot: e.slot, buy: e.is_buy, sol: Number(e.sol_amount) / L, user: e.user, price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves), rq: Number(e.real_quote_reserves) / L }); }
  else if (e.event === 'CompleteEvent') { const c = coins.get(e.mint); if (c) c.complete = e.slot; }
}
console.log(`creators with >1 coin: ${[...creatorCoins.values()].filter(n => n > 1).length} of ${creatorCoins.size}`);
for (const X of [15, 25, 40, 55, 70]) {
  let n = 0, g = 0; const mults: number[] = []; const drawdowns: number[] = [];
  for (const c of coins.values()) {
    const i = c.trades.findIndex(t => t.rq >= X);
    if (i < 0) continue;
    n++;
    if (c.complete > 0) g++;
    const ep = c.trades[i]!.price;
    let mx = 0, mn = Infinity;
    for (let j = i; j < c.trades.length; j++) { const m = c.trades[j]!.price / ep; mx = Math.max(mx, m); mn = Math.min(mn, m); }
    mults.push(mx); drawdowns.push(mn);
  }
  mults.sort((a, b) => a - b); drawdowns.sort((a, b) => a - b);
  const med = (a: number[]) => a[Math.floor(a.length / 2)]!.toFixed(2);
  console.log(`rq>=${X}: n=${n} grad%=${(100 * g / n).toFixed(0)} maxMult med ${med(mults)} p75 ${mults[Math.floor(mults.length * .75)]!.toFixed(2)} minMult med ${med(drawdowns)}`);
}
// slot-zero: devBuy bands
for (const [lo, hi] of [[0, 0.3], [0.3, 1], [1, 3], [3, 10]] as const) {
  let n = 0, big = 0, g = 0;
  for (const c of coins.values()) {
    let dev = 0; const ext5 = new Set<string>();
    for (const t of c.trades) {
      if (t.slot === c.created && t.buy && t.user === c.creator) dev += t.sol;
      if (t.slot <= c.created + 5 && t.buy && t.user !== c.creator) ext5.add(t.user);
    }
    if (dev < lo || dev >= hi || ext5.size < 2) continue;
    n++;
    let mx = 0; for (const t of c.trades) mx = Math.max(mx, t.price / c.p0);
    if (mx >= 5) big++;
    if (c.complete > 0) g++;
  }
  console.log(`devBuy [${lo},${hi}) ext5>=2: n=${n} >=5x%=${n ? (100 * big / n).toFixed(1) : 0} grad%=${n ? (100 * g / n).toFixed(1) : 0}`);
}
