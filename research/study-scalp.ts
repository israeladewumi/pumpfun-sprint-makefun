// Short-horizon studies: (1) momentum scalp after big buys, (2) dip-buy on proven coins.
// Forward return = liquidation value change for a 0.2 SOL entry filled at decision+2 slots,
// exit at fixed slot horizons, fees 1.25% each way + tx, no own-impact (small size approx).
import { loadDataset } from './sim.ts';
const KIT = '/home/hatch/workspace/makefun/kit-sprint-v2/kit/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e-kit';
const L = 1e9, FEE = 0.0125, TX = 105000 / L, STAKE = 0.2;
const ds = loadDataset(KIT);
interface Tr { slot: number; buy: boolean; sol: number; user: string; vq: number; vt: number; rq: number; price: number; }
interface Coin { created: number; creator: string; trades: Tr[]; complete: number; }
const coins = new Map<string, Coin>();
for (const e of ds.events) {
  if (e.event === 'CreateEvent') coins.set(e.mint, { created: e.slot, creator: e.creator, trades: [], complete: -1 });
  else if (e.event === 'TradeEvent') { const c = coins.get(e.mint); if (c) c.trades.push({ slot: e.slot, buy: e.is_buy, sol: Number(e.sol_amount) / L, user: e.user, vq: Number(e.virtual_quote_reserves), vt: Number(e.virtual_token_reserves), rq: Number(e.real_quote_reserves), price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves) }); }
  else if (e.event === 'CompleteEvent') { const c = coins.get(e.mint); if (c) c.complete = e.slot; }
}
function buyTokens(stakeSol: number, vq: number, vt: number): number {
  const spend = stakeSol * L;
  const net = spend / (1 + FEE);
  return (net * vt) / (vq + net);
}
function liq(tokens: number, vq: number, vt: number, rq: number): number {
  let q = (tokens * vq) / (vt + tokens); if (q > rq) q = rq;
  return (q * (1 - FEE)) / L - TX;
}
// forward exit: trail scheme: stop -8%, trail 10% arm +6%, max hold H slots. Returns net return fraction.
function fwdExit(c: Coin, ei: number, H: number): number {
  const e0 = c.trades[ei]!;
  const tokens = buyTokens(STAKE, e0.vq, e0.vt);
  const cost = STAKE + TX;
  let peak = 0; let last = liq(tokens, e0.vq, e0.vt, e0.rq);
  for (let j = ei; j < c.trades.length; j++) {
    const t = c.trades[j]!;
    if (t.slot > e0.slot + H) break;
    const v = liq(tokens, t.vq, t.vt, t.rq);
    last = v; if (v > peak) peak = v;
    const ret = v / cost - 1;
    if (ret <= -0.08) return ret;
    if (peak >= cost * 1.06 && v < peak * 0.9) return ret;
  }
  return last / cost - 1;
}
function report(name: string, rets: number[]) {
  if (!rets.length) { console.log(name, 'n=0'); return; }
  const s = [...rets].sort((a, b) => a - b);
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const win = rets.filter(r => r > 0).length / rets.length;
  console.log(`${name}: n=${rets.length} mean=${mean.toFixed(4)} med=${s[Math.floor(s.length / 2)]!.toFixed(4)} win%=${(100 * win).toFixed(1)} p90=${s[Math.floor(s.length * 0.9)]!.toFixed(3)}`);
}
// 1) momentum scalp: trigger trade is a buy >= B SOL, rq in range, age range; entry at +2 slots
for (const B of [0.5, 1, 2, 3]) {
  for (const H of [15, 40]) {
    const rets: number[] = [];
    for (const c of coins.values()) {
      const trs = c.trades;
      for (let i = 0; i < trs.length; i++) {
        const t = trs[i]!;
        if (!t.buy || t.sol < B || t.rq / L < 2 || t.rq / L > 60) continue;
        let ei = i; while (ei < trs.length && trs[ei]!.slot < t.slot + 2) ei++;
        if (ei >= trs.length) continue;
        rets.push(fwdExit(c, ei, H));
        i = ei + 5; // thin overlapping triggers
      }
    }
    report(`scalp buy>=${B} H=${H}`, rets);
  }
}
// 2) burst: net10>=N and buyers10>=3 and chg10 in range, rq 1..30
for (const N of [1, 2, 3]) {
  const rets: number[] = [];
  for (const c of coins.values()) {
    const trs = c.trades;
    for (let i = 3; i < trs.length; i++) {
      const t = trs[i]!;
      if (!t.buy || t.rq / L < 1 || t.rq / L > 30) continue;
      let net = 0; const buyers = new Set<string>(); let startP = t.price;
      for (let j = i; j >= 0 && trs[j]!.slot > t.slot - 10; j--) { net += trs[j]!.buy ? trs[j]!.sol : -trs[j]!.sol; if (trs[j]!.buy) buyers.add(trs[j]!.user); startP = trs[j]!.price; }
      if (net < N || buyers.size < 3) continue;
      const chg = t.price / startP - 1;
      if (chg < 0 || chg > 0.8) continue;
      let ei = i; while (ei < trs.length && trs[ei]!.slot < t.slot + 2) ei++;
      if (ei >= trs.length) continue;
      rets.push(fwdExit(c, ei, 120));
      i = ei + 10;
    }
  }
  report(`burst net10>=${N} H=120`, rets);
}
// 3) dip-buy proven: rq>=15, price 15-40% below ATH, last trade buy, net30>0
{
  const rets: number[] = [];
  for (const c of coins.values()) {
    const trs = c.trades; let ath = 0;
    for (let i = 0; i < trs.length; i++) {
      const t = trs[i]!; if (t.price > ath) ath = t.price;
      if (!t.buy || t.rq / L < 15) continue;
      const dd = 1 - t.price / ath;
      if (dd < 0.15 || dd > 0.4) continue;
      let net30 = 0; for (let j = i; j >= 0 && trs[j]!.slot > t.slot - 30; j--) net30 += trs[j]!.buy ? trs[j]!.sol : -trs[j]!.sol;
      if (net30 <= 0) continue;
      let ei = i; while (ei < trs.length && trs[ei]!.slot < t.slot + 2) ei++;
      if (ei >= trs.length) continue;
      rets.push(fwdExit(c, ei, 200));
      i = ei + 10;
    }
  }
  report('dip proven H=200', rets);
}
