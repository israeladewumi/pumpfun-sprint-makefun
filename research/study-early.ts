// Early-entry feature study: snapshot each coin at age ~12 slots (or when rq first >=0.5),
// record features, outcome = max multiple from entry price + reached rq>=25 / graduated.
import { loadDataset } from './sim.ts';
const KIT = '/home/hatch/workspace/makefun/kit-sprint-v2/kit/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e-kit';
const L = 1e9;
const ds = loadDataset(KIT);
interface Tr { slot: number; buy: boolean; sol: number; user: string; price: number; rq: number; }
interface Coin { mint: string; created: number; p0: number; creator: string; trades: Tr[]; complete: number; }
const coins = new Map<string, Coin>();
for (const e of ds.events) {
  if (e.event === 'CreateEvent') coins.set(e.mint, { mint: e.mint, created: e.slot, p0: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves), creator: e.creator, trades: [], complete: -1 });
  else if (e.event === 'TradeEvent') { const c = coins.get(e.mint); if (c) c.trades.push({ slot: e.slot, buy: e.is_buy, sol: Number(e.sol_amount) / L, user: e.user, price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves), rq: Number(e.real_quote_reserves) / L }); }
  else if (e.event === 'CompleteEvent') { const c = coins.get(e.mint); if (c) c.complete = e.slot; }
}
interface S { f: Record<string, number>; maxM: number; big: boolean; grad: boolean; win: number; }
const snaps: S[] = [];
let t0 = Infinity, t1 = -Infinity;
for (const e of ds.events) if (e.block_time) { if (e.block_time < t0) t0 = e.block_time; if (e.block_time > t1) t1 = e.block_time; }
const span = (t1 - t0) / 4;
const createTime = new Map<string, number>();
for (const e of ds.events) if (e.event === 'CreateEvent') createTime.set(e.mint, e.block_time ?? t0);
for (const c of coins.values()) {
  const trs = c.trades; if (trs.length < 8) continue;
  // snapshot index: first trade with age>=8 and rq>=0.4, age<=40
  let si = -1;
  for (let i = 0; i < trs.length; i++) { const a = trs[i]!.slot - c.created; if (a > 40) break; if (a >= 8 && trs[i]!.rq >= 0.4) { si = i; break; } }
  if (si < 0) continue;
  const t = trs[si]!;
  let net = 0, buySol = 0, sellSol = 0, devBuy = 0, firstExt = -1, maxSell = 0, bigBuy = 0;
  const buyers = new Set<string>(), bundle = new Set<string>(), holders = new Map<string, number>();
  for (let j = 0; j <= si; j++) {
    const u = trs[j]!;
    net += u.buy ? u.sol : -u.sol;
    if (u.buy) { buySol += u.sol; buyers.add(u.user); if (u.sol > bigBuy) bigBuy = u.sol; if (u.user !== c.creator && firstExt < 0) firstExt = u.sol; }
    else { sellSol += u.sol; if (u.sol > maxSell) maxSell = u.sol; }
    if (u.slot === c.created && u.buy && u.user === c.creator) devBuy += u.sol;
    if (u.slot === c.created && u.buy && u.user !== c.creator) bundle.add(u.user);
    holders.set(u.user, (holders.get(u.user) ?? 0) + (u.buy ? u.sol : -u.sol));
  }
  let nh = 0; for (const v of holders.values()) if (v > 0.001) nh++;
  const ep = t.price;
  let maxM = 0, maxRq = 0;
  for (let j = si; j < trs.length; j++) { maxM = Math.max(maxM, trs[j]!.price / ep); maxRq = Math.max(maxRq, trs[j]!.rq); }
  const createdTime = createTime.get(c.mint) ?? t0;
  snaps.push({
    f: { age: t.slot - c.created, rq: t.rq, runup: ep / c.p0 - 1, net, buyers: buyers.size, holders: nh, trades: si + 1, devBuy, bundle: bundle.size, firstExt, maxSell, bigBuy, buyShare: buySol / Math.max(1e-9, buySol + sellSol), vel: buySol / Math.max(1, t.slot - c.created) },
    maxM, big: maxRq >= 25, grad: c.complete > 0, win: Math.min(3, Math.floor((createdTime - t0) / span)),
  });
}
console.log(`snaps ${snaps.length}, big(rq>=25) ${snaps.filter(s => s.big).length}, grad ${snaps.filter(s => s.grad).length}, maxM>=3 ${snaps.filter(s => s.maxM >= 3).length}`);
const keys = Object.keys(snaps[0]!.f);
for (const k of keys) {
  const a = snaps.filter(s => s.maxM >= 3).map(s => s.f[k]!).sort((x, y) => x - y);
  const b = snaps.filter(s => s.maxM < 1.5).map(s => s.f[k]!).sort((x, y) => x - y);
  const med = (v: number[]) => v.length ? v[Math.floor(v.length / 2)]! : 0;
  console.log(`${k.padEnd(9)} winners(maxM>=3,n=${a.length}) med ${med(a).toFixed(3)} | dead(maxM<1.5,n=${b.length}) med ${med(b).toFixed(3)}`);
}
// simple rule scan
function rule(name: string, fn: (f: Record<string, number>) => boolean) {
  const sel = snaps.filter(s => fn(s.f));
  if (!sel.length) { console.log(name, 'none'); return; }
  const ev = sel.reduce((a, s) => a + (s.maxM >= 1.5 ? Math.max(0.8, s.maxM * 0.65) : 0.75) - 1 - 0.025, 0) / sel.length;
  console.log(`${name}: n=${sel.length} big%=${(100 * sel.filter(s => s.big).length / sel.length).toFixed(1)} maxM>=3%=${(100 * sel.filter(s => s.maxM >= 3).length / sel.length).toFixed(1)} roughEV=${ev.toFixed(3)} perWin=${[0, 1, 2, 3].map(w => sel.filter(s => s.win === w).length).join('/')}`);
}
rule('all', () => true);
rule('buyers>=4 & net>=0.5', f => f.buyers! >= 4 && f.net! >= 0.5);
rule('buyers>=5 & holders>=5 & runup 0.2..2', f => f.buyers! >= 5 && f.holders! >= 5 && f.runup! >= 0.2 && f.runup! <= 2);
rule('vel>=0.08 & buyers>=4', f => f.vel! >= 0.08 && f.buyers! >= 4);
rule('firstExt>=0.3 & bundle<=2 & buyers>=4', f => f.firstExt! >= 0.3 && f.bundle! <= 2 && f.buyers! >= 4);
rule('rq 0.5..4 & buyShare>=0.7 & buyers>=5', f => f.rq! >= 0.5 && f.rq! <= 4 && f.buyShare! >= 0.7 && f.buyers! >= 5);
rule('bigBuy>=0.5 & buyers>=4 & maxSell<=0.2', f => f.bigBuy! >= 0.5 && f.buyers! >= 4 && f.maxSell! <= 0.2);
rule('trades>=10 & net>=1 & holders>=6', f => f.trades! >= 10 && f.net! >= 1 && f.holders! >= 6);
