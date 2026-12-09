// Relative-strength rotation candidate (research): each batch, rank active
// curves by recent net inflow scaled by curve size, hold the top few, add
// cap-sized chunks while a coin stays ranked, exit on rank decay / stops.
import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  topK: number;
  keepRank: number;
  minRq: number;
  maxRq: number;
  maxAge: number;
  minHolders: number;
  minFlow10: number;
  minAthFrac: number;
  stakeTop: number;
  stakeDecay: number;
  maxExposure: number;
  stopLoss: number;
  trailArm: number;
  trail: number;
  gradRq: number;
  gradFrac: number;
  rankGrace: number;
  buySlipBps: number;
  targetCoins: number;
  paceSecs: number;
  guardProbeSol: number;
  equityHalf: number;
  equityStop: number;
  flowW: number;
  scoreBuyersW: number;
}

export const DEFAULT_PARAMS: Params = {
  topK: 4,
  keepRank: 8,
  minRq: 1.0,
  maxRq: 60,
  maxAge: 1500,
  minHolders: 5,
  minFlow10: 0.3,
  minAthFrac: 0.7,
  stakeTop: 3.5,
  stakeDecay: 0.65,
  maxExposure: 9.5,
  stopLoss: 0.12,
  trailArm: 0.35,
  trail: 0.22,
  gradRq: 60,
  gradFrac: 0.5,
  rankGrace: 25,
  buySlipBps: 600,
  targetCoins: 30,
  paceSecs: 18000,
  guardProbeSol: 0.012,
  equityHalf: 7.5,
  equityStop: 6.0,
  flowW: 10,
  scoreBuyersW: 0.05,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

interface Tr { slot: number; buy: boolean; sol: number; user: string; price: number; }
interface Tape { created: number | null; creator: string; trades: Tr[]; ath: number; devSoldBig: boolean; netByUser: Map<string, number>; lastExit: number; entries: number; }
interface Held { opened: number; invested: number; peakValue: number; lastValue: number; lastRet: number; exiting: boolean; filled: boolean; outRankSince: number; gradDone: boolean; }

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
    if (!t) { t = { created: null, creator: '', trades: [], ath: 0, devSoldBig: false, netByUser: new Map(), lastExit: -1e12, entries: 0 }; tapes.set(mint, t); }
    return t;
  };
  const flow = (t: Tape, now: number, w: number) => { let n = 0; for (let i = t.trades.length - 1; i >= 0; i--) { const tr = t.trades[i]!; if (tr.slot <= now - w) break; n += tr.buy ? tr.sol : -tr.sol; } return n; };
  const buyersIn = (t: Tape, now: number, w: number) => { const s = new Set<string>(); for (let i = t.trades.length - 1; i >= 0; i--) { const tr = t.trades[i]!; if (tr.slot <= now - w) break; if (tr.buy) s.add(tr.user); } return s.size; };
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
      for (const f of batch.fills) {
        if (f.status !== 'filled' || f.client_id.startsWith('_')) continue;
        if (f.side === 'buy') tripBought.set(f.mint, (tripBought.get(f.mint) ?? 0) + Number(f.quote_lamports) / LAMPORTS);
        else if ((tripBought.get(f.mint) ?? 0) >= 0.01 && !state.positions.has(f.mint)) { rtCoins.add(f.mint); tripBought.delete(f.mint); }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) { if (firstTime === null) firstTime = e.block_time; if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time; }
        if (e.event === 'CreateEvent') { const t = tapeOf(e.mint); t.created = e.slot; t.creator = e.creator; }
        else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
          t.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price });
          t.netByUser.set(e.user, (t.netByUser.get(e.user) ?? 0) + (e.is_buy ? sol : -sol));
          if (price > t.ath) t.ath = price;
          if (!e.is_buy && e.user === t.creator && sol >= 0.5) t.devSoldBig = true;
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

      // rank active curves
      interface R { mint: Pubkey; score: number; rq: number; }
      const ranked: R[] = [];
      for (const mint of traded) {
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const t = tapes.get(mint)!;
        if (t.created === null || t.devSoldBig) continue;
        const age = now - t.created;
        if (age > p.maxAge) continue;
        const rq = Number(curve.real_quote_reserves) / LAMPORTS;
        if (rq < p.minRq || rq > p.maxRq) continue;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        if (t.ath > 0 && price / t.ath < p.minAthFrac) continue;
        if (holdersOf(t) < p.minHolders) continue;
        const f = flow(t, now, p.flowW);
        if (f < p.minFlow10) continue;
        ranked.push({ mint, score: f / Math.sqrt(rq + 1) + buyersIn(t, now, 30) * p.scoreBuyersW, rq });
      }
      ranked.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      const rankOf = new Map<Pubkey, number>();
      ranked.forEach((r, i) => rankOf.set(r.mint, i));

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
        const rq = Number(curve.real_quote_reserves) / LAMPORTS;
        const rank = rankOf.get(mint);
        if (rank === undefined || rank >= p.keepRank) { if (h.outRankSince < 0) h.outRankSince = now; } else h.outRankSince = -1;
        let exit = h.exiting;
        if (!exit && ret <= -p.stopLoss) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && h.outRankSince >= 0 && now - h.outRankSince > p.rankGrace && ret < 0.35) exit = true;
        if (exit) { h.exiting = true; sellFrac(mint, 1); continue; }
        if (!h.gradDone && rq >= p.gradRq) { if (sellFrac(mint, p.gradFrac)) h.gradDone = true; }
      }
      for (const mint of probes) {
        const pos = state.positions.get(mint); const curve = state.curves.get(mint);
        if (!pos) { if (!pending.has(mint)) probes.delete(mint); continue; }
        if (!curve || curve.complete || pending.has(mint) || orders.length >= cap) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let exposure = 0;
      for (const [mint, h] of held) exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);

      if (sizeScale > 0) {
        // entries + adds toward rank-based stake targets
        for (let i = 0; i < Math.min(p.topK, ranked.length); i++) {
          if (orders.length >= cap) break;
          const r = ranked[i]!;
          const target = p.stakeTop * Math.pow(p.stakeDecay, i) * sizeScale;
          const h = held.get(r.mint);
          if (!h) {
            if (slotsLeft <= 0 || pending.has(r.mint) || probes.has(r.mint)) continue;
            const t = tapeOf(r.mint);
            if (t.entries >= 3 || now - t.lastExit < 120) continue;
            const capSol = Number(state.maxBuyLamports(r.mint)) / LAMPORTS;
            const amount = Math.min(capSol * 0.97, target, p.maxExposure - exposure, free - tx);
            if (amount < 0.011) continue;
            orders.push({ side: 'buy', mint: r.mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            free -= amount + tx; exposure += amount; slotsLeft--;
            t.entries++;
            held.set(r.mint, { opened: now, invested: amount, peakValue: 0, lastValue: 0, lastRet: 0, exiting: false, filled: false, outRankSince: -1, gradDone: false });
          } else if (h.filled && !h.exiting && !pending.has(r.mint) && h.invested < target) {
            const capSol = Number(state.maxBuyLamports(r.mint)) / LAMPORTS;
            const amount = Math.min(capSol * 0.97, target - h.invested, p.maxExposure - exposure, free - tx);
            if (amount < 0.011) continue;
            orders.push({ side: 'buy', mint: r.mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            free -= amount + tx; exposure += amount; h.invested += amount;
          }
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
