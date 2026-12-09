// Three-lane candidate: slot-zero organic probe, selective early entry,
// graduation squeeze (buy curves already past ~40 SOL of real reserves,
// where completion odds and remaining multiple are both favourable).
import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  // slot-zero lane
  szMaxAge: number;
  szMaxDevBuy: number;
  szMinExtBuyers: number;
  szMaxRq: number;
  szProbeSol: number;
  // early selective lane
  eMaxAge: number;
  eMinRq: number;
  eMaxRq: number;
  eMinNet10: number;
  eMinBuyers30: number;
  eMinHolders: number;
  eMaxBundle: number;
  eMinFirstExt: number;
  eMaxBigSell: number;
  eMinDevBuy: number;
  eMaxDevBuy: number;
  eProbeSol: number;
  // squeeze lane
  sqMinRq: number;
  sqMaxRq: number;
  sqMinHolders: number;
  sqMinFlow30: number;
  sqMinAthFrac: number;
  sqStakeSol: number;
  sqStallSlots: number;
  sqStallMaxRet: number;
  // shared sizing / exits
  maxStakeSol: number;
  maxExposureSol: number;
  pyrMinRet: number;
  pyrMinFlow10: number;
  stopLoss: number;
  trailArm: number;
  trail: number;
  tp1At: number;
  tp1Frac: number;
  timeStop: number;
  timeStopExtend: number;
  extendIfUp: number;
  fadeNet10: number;
  buySlipBps: number;
  cooldown: number;
  maxEntries: number;
  targetCoins: number;
  paceSecs: number;
  guardProbeSol: number;
  equityHalf: number;
  equityStop: number;
}

export const DEFAULT_PARAMS: Params = {
  szMaxAge: 8,
  szMaxDevBuy: 0.5,
  szMinExtBuyers: 2,
  szMaxRq: 3,
  szProbeSol: 0.08,
  eMaxAge: 45,
  eMinRq: 0.8,
  eMaxRq: 9,
  eMinNet10: 0.3,
  eMinBuyers30: 3,
  eMinHolders: 5,
  eMaxBundle: 3,
  eMinFirstExt: 0.3,
  eMaxBigSell: 0.3,
  eMinDevBuy: 0.1,
  eMaxDevBuy: 2.5,
  eProbeSol: 0.1,
  sqMinRq: 40,
  sqMaxRq: 72,
  sqMinHolders: 18,
  sqMinFlow30: 0,
  sqMinAthFrac: 0.8,
  sqStakeSol: 5.0,
  sqStallSlots: 200,
  sqStallMaxRet: 0.05,
  maxStakeSol: 2.0,
  maxExposureSol: 9.5,
  pyrMinRet: -0.12,
  pyrMinFlow10: -0.2,
  stopLoss: 0.12,
  trailArm: 0.1,
  trail: 0.12,
  tp1At: 0.3,
  tp1Frac: 0.25,
  timeStop: 400,
  timeStopExtend: 900,
  extendIfUp: 0.2,
  fadeNet10: 0.8,
  buySlipBps: 400,
  cooldown: 200,
  maxEntries: 2,
  targetCoins: 30,
  paceSecs: 18000,
  guardProbeSol: 0.012,
  equityHalf: 8.2,
  equityStop: 7.2,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

interface Tr { slot: number; buy: boolean; sol: number; user: string; price: number; }
interface Tape {
  created: number | null; creator: string; createPrice: number; devBuy: number;
  firstExtBuy: number; maxSell: number; trades: Tr[]; ath: number;
  bundleBuyers: Set<string>; extEarly: Set<string>; devSoldBig: boolean;
  entries: number; lastExit: number; netByUser: Map<string, number>;
}
interface Held {
  opened: number; invested: number; peakValue: number; lastValue: number; lastRet: number;
  tp1Done: boolean; exiting: boolean; filled: boolean; squeeze: boolean; lastRqProgress: number; peakRq: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const probes = new Set<Pubkey>();
  const rtCoins = new Set<Pubkey>();
  const tripBought = new Map<Pubkey, number>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (!t) { t = { created: null, creator: '', createPrice: 0, devBuy: 0, firstExtBuy: -1, maxSell: 0, trades: [], ath: 0, bundleBuyers: new Set(), extEarly: new Set(), devSoldBig: false, entries: 0, lastExit: -1e12, netByUser: new Map() }; tapes.set(mint, t); }
    return t;
  };
  const flow = (t: Tape, now: number, w: number) => { let n = 0; for (let i = t.trades.length - 1; i >= 0; i--) { const tr = t.trades[i]!; if (tr.slot <= now - w) break; n += tr.buy ? tr.sol : -tr.sol; } return n; };
  const buyersIn = (t: Tape, now: number, w: number) => { const s = new Set<string>(); for (let i = t.trades.length - 1; i >= 0; i--) { const tr = t.trades[i]!; if (tr.slot <= now - w) break; if (tr.buy) s.add(tr.user); } return s.size; };
  const chgIn = (t: Tape, now: number, w: number) => { let start = -1; let last = 0; for (const tr of t.trades) { if (tr.slot <= now - w) { start = tr.price; continue; } if (start < 0) start = tr.price; last = tr.price; } return start > 0 ? last / start - 1 : 0; };
  const holdersOf = (t: Tape) => { let n = 0; for (const v of t.netByUser.values()) if (v > 0.001) n++; return n; };
  const liqValue = (state: BotState, mint: Pubkey, batch: Batch) => {
    const pos = state.positions.get(mint); const curve = state.curves.get(mint);
    if (!pos || !curve) return 0;
    const mk = batch.marks.find((m) => m.mint === mint);
    const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
    const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
    const rq = mk ? Number(mk.real_quote_reserves) : Number(curve.real_quote_reserves);
    const tokens = Number(pos.token_amount);
    let q = (tokens * vq) / (vt + tokens); if (q > rq) q = rq;
    return (q * (1 - CURVE_FEE)) / LAMPORTS - Number(state.txFeeLamports()) / LAMPORTS;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      const devSellNow = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status !== 'filled' || f.client_id.startsWith('_')) continue;
        if (f.side === 'buy') tripBought.set(f.mint, (tripBought.get(f.mint) ?? 0) + Number(f.quote_lamports) / LAMPORTS);
        else if ((tripBought.get(f.mint) ?? 0) >= 0.01 && !state.positions.has(f.mint)) { rtCoins.add(f.mint); tripBought.delete(f.mint); }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) { if (firstTime === null) firstTime = e.block_time; if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time; }
        if (e.event === 'CreateEvent') { const t = tapeOf(e.mint); t.created = e.slot; t.creator = e.creator; t.createPrice = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves); }
        else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
          t.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price });
          t.netByUser.set(e.user, (t.netByUser.get(e.user) ?? 0) + (e.is_buy ? sol : -sol));
          if (price > t.ath) t.ath = price;
          if (!e.is_buy && sol > t.maxSell) t.maxSell = sol;
          if (e.is_buy && e.user !== t.creator && t.firstExtBuy < 0) t.firstExtBuy = sol;
          if (t.created !== null && e.slot === t.created && e.is_buy && e.user === t.creator) t.devBuy += sol;
          if (t.created !== null && e.slot === t.created && e.is_buy && e.user !== t.creator) t.bundleBuyers.add(e.user);
          if (t.created !== null && e.slot <= t.created + 5 && e.is_buy && e.user !== t.creator) t.extEarly.add(e.user);
          if (!e.is_buy && e.user === t.creator && sol >= 0.5) { t.devSoldBig = true; devSellNow.add(e.mint); }
          traded.add(e.mint);
        }
      }
      for (const mint of traded) { const t = tapes.get(mint)!; let cut = 0; while (cut < t.trades.length && t.trades[cut]!.slot <= now - 340) cut++; if (cut > 0) t.trades.splice(0, cut); }
      const pending = new Set<Pubkey>();
      for (const po of state.pending.values()) pending.add(po.order.mint);
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;
      let equity = Number(state.cash) / LAMPORTS;
      for (const mint of state.positions.keys()) equity += Math.max(0, liqValue(state, mint, batch));
      const sizeScale = equity < p.equityStop ? 0 : equity < p.equityHalf ? 0.5 : 1;
      const sellFrac = (mint: Pubkey, frac: number) => {
        const pos = state.positions.get(mint);
        if (!pos || orders.length >= cap || pending.has(mint)) return false;
        const part = (pos.token_amount * BigInt(Math.round(frac * 1000))) / 1000n;
        if (part <= 0n) return false;
        orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
        return true;
      };

      // exits
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (!pos) { if (!pending.has(mint)) { held.delete(mint); const t = tapeOf(mint); if (h.filled) t.lastExit = now; else t.entries--; } continue; }
        h.filled = true;
        if (!curve || curve.complete) continue;
        const value = liqValue(state, mint, batch);
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        const ret = cost > 0 ? value / cost - 1 : 0;
        h.lastRet = ret;
        const t = tapeOf(mint);
        const rq = Number(curve.real_quote_reserves) / LAMPORTS;
        if (rq > h.peakRq + 0.5) { h.peakRq = rq; h.lastRqProgress = now; }
        let exit = h.exiting;
        if (!exit && ret <= -p.stopLoss) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && flow(t, now, 10) < -p.fadeNet10 && ret < 0.05) exit = true;
        if (!exit && devSellNow.has(mint) && ret < 0.05) exit = true;
        if (!exit && h.squeeze && now - h.lastRqProgress > p.sqStallSlots && ret < p.sqStallMaxRet) exit = true;
        const limit = ret >= p.extendIfUp ? p.timeStopExtend : p.timeStop;
        if (!exit && !h.squeeze && now - h.opened > limit) exit = true;
        if (exit) { h.exiting = true; sellFrac(mint, 1); continue; }
        if (!h.tp1Done && ret >= p.tp1At) { if (sellFrac(mint, p.tp1Frac)) h.tp1Done = true; }
      }
      for (const mint of probes) {
        const pos = state.positions.get(mint); const curve = state.curves.get(mint);
        if (!pos) { if (!pending.has(mint)) probes.delete(mint); continue; }
        if (!curve || curve.complete || pending.has(mint) || orders.length >= cap) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // candidates
      interface Cand { mint: Pubkey; score: number; lane: 'sz' | 'e' | 'sq'; }
      const cands: Cand[] = [];
      for (const mint of traded) {
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        if (pending.has(mint) || probes.has(mint) || held.has(mint)) continue;
        const t = tapes.get(mint)!;
        if (t.created === null || t.devSoldBig) continue;
        const age = now - t.created;
        if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
        const rq = Number(curve.real_quote_reserves) / LAMPORTS;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const lastTr = t.trades[t.trades.length - 1];
        if (!lastTr || !lastTr.buy) continue;
        const holders = holdersOf(t);
        // squeeze lane (highest priority score)
        if (rq >= p.sqMinRq && rq <= p.sqMaxRq && holders >= p.sqMinHolders && flow(t, now, 30) > p.sqMinFlow30 && (t.ath <= 0 || price / t.ath >= p.sqMinAthFrac)) {
          cands.push({ mint, score: 100 + rq, lane: 'sq' });
          continue;
        }
        // slot-zero lane
        if (age >= 1 && age <= p.szMaxAge && t.devBuy <= p.szMaxDevBuy && t.extEarly.size >= p.szMinExtBuyers && rq <= p.szMaxRq && rq >= 0.2) {
          cands.push({ mint, score: 50 + t.extEarly.size, lane: 'sz' });
          continue;
        }
        // early selective lane
        if (
          age >= 2 && age <= p.eMaxAge && rq >= p.eMinRq && rq <= p.eMaxRq &&
          t.bundleBuyers.size <= p.eMaxBundle && t.maxSell <= p.eMaxBigSell &&
          t.devBuy >= p.eMinDevBuy && t.devBuy <= p.eMaxDevBuy &&
          t.firstExtBuy >= p.eMinFirstExt && holders >= p.eMinHolders && t.trades.length >= 5
        ) {
          const net10 = flow(t, now, 10);
          if (net10 >= p.eMinNet10 && chgIn(t, now, 10) > 0 && buyersIn(t, now, 30) >= p.eMinBuyers30) {
            cands.push({ mint, score: 10 + net10, lane: 'e' });
          }
        }
      }
      cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let exposure = 0;
      for (const [mint, h] of held) exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);

      // squeeze priority: evict weakest non-squeeze position if a squeeze candidate waits
      if (sizeScale > 0 && slotsLeft <= 0 && cands.some((c) => c.lane === 'sq') && orders.length < cap) {
        let worst: Pubkey | null = null; let worstRet = Infinity;
        for (const [mint, h] of held) {
          if (h.squeeze || !h.filled || h.exiting || pending.has(mint)) continue;
          if (now - h.opened < 100 || h.lastRet >= 0.15) continue;
          if (h.lastRet < worstRet) { worstRet = h.lastRet; worst = mint; }
        }
        if (worst !== null && sellFrac(worst, 1)) held.get(worst)!.exiting = true;
      }

      if (sizeScale > 0) {
        for (const c of cands) {
          if (orders.length >= cap || slotsLeft <= 0) break;
          const capSol = Number(state.maxBuyLamports(c.mint)) / LAMPORTS;
          const want = c.lane === 'sq' ? p.sqStakeSol : c.lane === 'sz' ? p.szProbeSol : p.eProbeSol;
          const amount = Math.min(capSol * 0.97, want * sizeScale, p.maxExposureSol - exposure, free - tx);
          if (amount < 0.011) continue;
          orders.push({ side: 'buy', mint: c.mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: p.buySlipBps });
          free -= amount + tx; exposure += amount; slotsLeft--;
          const t = tapeOf(c.mint); t.entries++;
          const curve = state.curves.get(c.mint)!;
          held.set(c.mint, { opened: now, invested: amount, peakValue: 0, lastValue: 0, lastRet: 0, tp1Done: false, exiting: false, filled: false, squeeze: c.lane === 'sq', lastRqProgress: now, peakRq: Number(curve.real_quote_reserves) / LAMPORTS });
        }
        // pyramiding toward lane stake targets
        for (const [mint, h] of held) {
          if (orders.length >= cap) break;
          if (!h.filled || h.exiting || pending.has(mint)) continue;
          const target = (h.squeeze ? p.sqStakeSol : p.maxStakeSol) * sizeScale;
          if (h.invested >= target) continue;
          const pos = state.positions.get(mint); const curve = state.curves.get(mint);
          if (!pos || !curve || curve.complete) continue;
          const t = tapeOf(mint);
          if (!h.squeeze && (h.lastRet < p.pyrMinRet || flow(t, now, 10) < p.pyrMinFlow10)) continue;
          if (h.squeeze && flow(t, now, 30) < -1) continue;
          const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
          const amount = Math.min(capSol * 0.97, target - h.invested, p.maxExposureSol - exposure, free - tx);
          if (amount < 0.011) continue;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: p.buySlipBps });
          free -= amount + tx; exposure += amount; h.invested += amount;
        }
      }

      if (probes.size === 0 && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        if (rtCoins.size < Math.ceil(p.targetCoins * pace)) {
          let best: Pubkey | null = null; let bestRq = 0;
          for (const mint of traded) {
            if (held.has(mint) || probes.has(mint) || pending.has(mint) || state.positions.has(mint) || rtCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (!curve || curve.complete) continue;
            const rq = Number(curve.real_quote_reserves) / LAMPORTS;
            if (rq >= 15 && rq > bestRq) { bestRq = rq; best = mint; }
          }
          if (best !== null && orders.length < cap && free >= p.guardProbeSol + 2 * tx) {
            orders.push({ side: 'buy', mint: best, quote_lamports: BigInt(Math.floor(p.guardProbeSol * LAMPORTS)), max_slippage_bps: 1000 });
            probes.add(best);
          }
        }
      }
      return orders;
    },
  };
}
