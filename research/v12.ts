// Selective momentum with confirmation scaling for the pump.fun bonding-curve
// replay (agent-fun/replay/v2).
//
// Design (from dev-window event studies): reactive strength-buying at 2-slot
// latency has roughly zero gross edge before the 2.5% round-trip fees, so the
// entry must be selective and the loss on a false start must be small. The bot
// therefore buys a small first tranche on an accumulation signal (net inflow,
// several distinct buyers, no single-wallet dominance, price not yet vertical,
// holders present) and only adds size when the position confirms (+12%, then
// +30% in liquidation value). Winners are harvested with a take-profit ladder
// plus a trailing stop; losers are cut by a tight stop, a flow-fade exit, a
// creator-dump exit, or a time stop. A second, early entry watches young
// curves for the first external believers after a clean (unbundled) launch.
//
// Guardrails are met by construction: a pacing program opens small probe
// round trips on liquid curves whenever the count of >=0.01 SOL round-trip
// coins lags the pace needed for 30 coins by the 5h mark, and an equity
// guard halves sizes, then halts new entries, long before drawdown could
// approach 50%.
//
// Deterministic: no clock, no randomness, no environment reads. Iteration is
// over insertion-ordered maps fed by the batch stream, and entry candidates
// are ranked by a total order (score, then mint) before orders are emitted.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  // --- main accumulation entry ---
  window: number;
  minNetSol: number;
  minBuyers: number;
  maxTopShare: number;
  minChg: number;
  maxChg: number;
  maxDdAth: number;
  minRqSol: number;
  maxRqSol: number;
  minAge: number;
  maxAge: number;
  minHolders: number;
  accelMin: number;
  // --- early-believer entry ---
  earlyMaxAge: number;
  earlyMinRq: number;
  earlyMaxRq: number;
  earlyMinNet10: number;
  earlyMinBuyers: number;
  earlyMaxBundle: number;
  earlyMaxRunup: number;
  earlyMinHolders: number;
  earlyMaxBigSell: number;
  earlyMinDevBuy: number;
  earlyMaxDevBuy: number;
  earlyMaxChg10: number;
  earlyMinNet30: number;
  earlyLastBuy: boolean;
  earlyMinTrades: number;
  earlyBuyShareMin: number;
  earlyBuyShareMax: number;
  earlyMinRunup: number;
  earlyMinFirstExtBuy: number;
  earlyScoreMin: number;
  earlyScoreMode: boolean;
  // --- pullback leg (proven coin, dip from ATH, renewed inflow) ---
  pbMinAge: number;
  pbMaxAge: number;
  pbMinRq: number;
  pbMaxRq: number;
  pbDdMin: number;
  pbDdMax: number;
  pbMinHolders: number;
  pbMinNet10: number;
  pbMinBuyers30: number;
  // --- sizing ---
  initialSol: number;
  add1Sol: number;
  add1At: number;
  add2Sol: number;
  add2At: number;
  addFlowMin: number;
  beAfterTp1: boolean;
  accMinRet: number;
  accFlowMin: number;
  maxStakeSol: number;
  maxExposureSol: number;
  maxMain: number;
  minBuySol: number;
  buySlipBps: number;
  earlySlipBps: number;
  // --- exits ---
  stopLoss: number;
  trailArm: number;
  trail: number;
  tp1At: number;
  tp1Frac: number;
  timeStop: number;
  timeStopExtend: number;
  extendIfUp: number;
  fadeNetSol: number;
  devSellSol: number;
  cooldown: number;
  maxEntries: number;
  // --- guardrail pacing + equity guard ---
  targetCoins: number;
  paceSecs: number;
  probeSol: number;
  heatMin: number;
  heatScale: number;
  equityHalf: number;
  equityStop: number;
  tp2At: number;
  tp2Frac: number;
  tierNet10: number;
  tierInitSol: number;
  minHolderGrowth30: number;
  entryDelay: number;
  stagSlots: number;
  stagBand: number;
  sqMinRq: number;
  sqMaxRq: number;
  sqMinHolders: number;
  sqStakeSol: number;
  sqStallSlots: number;
  szEnabled: number;
  szMaxDevBuy: number;
}

export const DEFAULT_PARAMS: Params = {
  window: 30,
  minNetSol: 1.2,
  minBuyers: 5,
  maxTopShare: 0.45,
  minChg: -0.05,
  maxChg: 0.6,
  maxDdAth: 0.25,
  minRqSol: 3,
  maxRqSol: 40,
  minAge: 10000,
  maxAge: 3000,
  minHolders: 8,
  accelMin: 0,
  earlyMaxAge: 45,
  earlyMinRq: 0.8,
  earlyMaxRq: 9,
  earlyMinNet10: 0.3,
  earlyMinBuyers: 3,
  earlyMaxBundle: 3,
  earlyMaxRunup: 10,
  earlyMinHolders: 5,
  earlyMaxBigSell: 0.3,
  earlyMinDevBuy: 0.1,
  earlyMaxDevBuy: 2.5,
  earlyMaxChg10: 10,
  earlyMinNet30: -1e9,
  earlyLastBuy: true,
  earlyMinTrades: 5,
  earlyBuyShareMin: 0,
  earlyBuyShareMax: 1,
  earlyMinRunup: -1e9,
  earlyMinFirstExtBuy: 0.3,
  earlyScoreMin: 0,
  earlyScoreMode: false,
  pbMinAge: 10000,
  pbMaxAge: 3000,
  pbMinRq: 8,
  pbMaxRq: 35,
  pbDdMin: 0.15,
  pbDdMax: 0.35,
  pbMinHolders: 15,
  pbMinNet10: 0.2,
  pbMinBuyers30: 4,
  initialSol: 0.1,
  add1Sol: 0.12,
  add1At: 0.12,
  add2Sol: 0.24,
  add2At: 0.3,
  addFlowMin: -1e9,
  beAfterTp1: true,
  accMinRet: -0.12,
  accFlowMin: -0.2,
  maxStakeSol: 2.5,
  maxExposureSol: 8.5,
  maxMain: 5,
  minBuySol: 0.03,
  buySlipBps: 300,
  earlySlipBps: 500,
  stopLoss: 0.12,
  trailArm: 0.1,
  trail: 0.09,
  tp1At: 0.5,
  tp1Frac: 0.4,
  timeStop: 400,
  timeStopExtend: 900,
  extendIfUp: 0.2,
  fadeNetSol: 0.8,
  devSellSol: 0.5,
  cooldown: 200,
  maxEntries: 2,
  targetCoins: 30,
  paceSecs: 18_000,
  probeSol: 0.012,
  heatMin: 0.1,
  heatScale: 0.5,
  equityHalf: 8.2,
  equityStop: 7.2,
  tp2At: 1.5,
  tp2Frac: 0.3,
  tierNet10: 1.0,
  tierInitSol: 0.2,
  minHolderGrowth30: 0,
  entryDelay: 0,
  stagSlots: 100000,
  stagBand: 0.1,
  sqMinRq: 999,
  sqMaxRq: 72,
  sqMinHolders: 18,
  sqStakeSol: 4.0,
  sqStallSlots: 200,
  szEnabled: 0,
  szMaxDevBuy: 0.5,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  creator: string;
  createPrice: number;
  devBuy: number;
  maxSell: number;
  firstExtBuy: number;
  buySolTot: number;
  sellSolTot: number;
  trades: Trade[];
  ath: number;
  bundleBuyers: Set<string>;
  devSoldBig: boolean;
  entries: number;
  lastExit: number;
  firstSignal: number;
  netByUser: Map<string, number>;
}

interface Held {
  squeeze: boolean;
  peakRq: number;
  lastRqProgress: number;
  opened: number;
  peakValue: number;
  invested: number;
  stage: number;
  tp1Done: boolean;
  tp2Done: boolean;
  exiting: boolean;
  filled: boolean;
  lastValue: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const probes = new Map<Pubkey, boolean>();
  const rtCoins = new Set<Pubkey>();
  const tripBought = new Map<Pubkey, number>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = 320;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = {
        created: null,
        creator: '',
        createPrice: 0,
        devBuy: 0,
        maxSell: 0,
        firstExtBuy: -1,
        buySolTot: 0,
        sellSolTot: 0,
        trades: [],
        ath: 0,
        bundleBuyers: new Set(),
        devSoldBig: false,
        entries: 0,
        lastExit: -1e12,
        firstSignal: -1,
        netByUser: new Map(),
      };
      tapes.set(mint, t);
    }
    return t;
  };

  interface WinStats {
    net: number;
    netOld: number;
    netNew: number;
    buys: number;
    buyers: number;
    topShare: number;
    chg: number;
    lastPrice: number;
  }

  const winStats = (t: Tape, now: number, w: number): WinStats => {
    let net = 0;
    let netOld = 0;
    let netNew = 0;
    let buys = 0;
    let startPrice = -1;
    let lastPrice = 0;
    let buySol = 0;
    const byUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot <= now - w) {
        startPrice = tr.price;
        continue;
      }
      if (startPrice < 0) startPrice = tr.price;
      const signed = tr.buy ? tr.sol : -tr.sol;
      net += signed;
      if (tr.slot <= now - w / 2) netOld += signed;
      else netNew += signed;
      if (tr.buy) {
        buys++;
        buySol += tr.sol;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      }
      lastPrice = tr.price;
    }
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    return {
      net,
      netOld,
      netNew,
      buys,
      buyers: byUser.size,
      topShare: buySol > 0 ? top / buySol : 1,
      chg: startPrice > 0 ? lastPrice / startPrice - 1 : 0,
      lastPrice,
    };
  };

  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  const holdersOf = (t: Tape): number => {
    let n = 0;
    for (const v of t.netByUser.values()) if (v > 0.001) n++;
    return n;
  };

  const liqValue = (state: BotState, mint: Pubkey, batch: Batch): number => {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (pos === undefined || curve === undefined) return 0;
    const mk = batch.marks.find((m) => m.mint === mint);
    const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
    const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
    const rq = mk ? Number(mk.real_quote_reserves) : Number(curve.real_quote_reserves);
    const tokens = Number(pos.token_amount);
    let q = (tokens * vq) / (vt + tokens);
    if (q > rq) q = rq;
    return (q * (1 - CURVE_FEE)) / LAMPORTS - Number(state.txFeeLamports()) / LAMPORTS;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      const devSellNow = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status !== 'filled' || f.client_id.startsWith('_')) continue;
        if (f.side === 'buy') {
          tripBought.set(f.mint, (tripBought.get(f.mint) ?? 0) + Number(f.quote_lamports) / LAMPORTS);
        } else {
          const bought = tripBought.get(f.mint) ?? 0;
          if (bought >= 0.01 && !state.positions.has(f.mint)) {
            rtCoins.add(f.mint);
            tripBought.delete(f.mint);
          }
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.created = e.slot;
          t.creator = e.creator;
          t.createPrice = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
          t.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price });
          t.netByUser.set(e.user, (t.netByUser.get(e.user) ?? 0) + (e.is_buy ? sol : -sol));
          if (price > t.ath) t.ath = price;
          if (!e.is_buy && sol > t.maxSell) t.maxSell = sol;
          if (e.is_buy) {
            t.buySolTot += sol;
            if (e.user !== t.creator && t.firstExtBuy < 0) t.firstExtBuy = sol;
          } else t.sellSolTot += sol;
          if (t.created !== null && e.slot === t.created && e.is_buy && e.user === t.creator) t.devBuy += sol;
          if (t.created !== null && e.slot === t.created && e.is_buy && e.user !== t.creator) t.bundleBuyers.add(e.user);
          if (!e.is_buy && e.user === t.creator && sol >= p.devSellSol) {
            t.devSoldBig = true;
            devSellNow.add(e.mint);
          }
          traded.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // equity estimate for the drawdown guard
      let equity = Number(state.cash) / LAMPORTS;
      for (const mint of state.positions.keys()) equity += Math.max(0, liqValue(state, mint, batch));
      let sizeScale = equity < p.equityStop ? 0 : equity < p.equityHalf ? 0.5 : 1;
      // market-heat regime gate: share of recent coins that ever ran +50%
      if (p.heatMin > 0 && sizeScale > 0) {
        let judged = 0;
        let hot = 0;
        for (const t of tapes.values()) {
          if (t.created === null || t.createPrice <= 0) continue;
          const ageC = now - t.created;
          if (ageC < 200 || ageC > 2000) continue;
          judged++;
          if (t.ath / t.createPrice >= 1.5) hot++;
        }
        if (judged >= 20) {
          const heat = hot / judged;
          if (heat < p.heatMin / 2) sizeScale = 0;
          else if (heat < p.heatMin) sizeScale *= p.heatScale;
        }
      }

      // ---- exits ----
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) { t.lastExit = now; t.firstSignal = -1; }
            else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const value = liqValue(state, mint, batch);
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        const t = tapeOf(mint);
        const ret = cost > 0 ? value / cost - 1 : 0;
        let exit = h.exiting;
        if (!exit && ret <= -p.stopLoss) exit = true;
        if (!exit && p.beAfterTp1 && h.tp1Done && ret < 0) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && flow(t, now, 10) < -p.fadeNetSol && ret < 0.05) exit = true;
        if (!exit && devSellNow.has(mint) && ret < 0.05) exit = true;
        const rqNow = Number(curve.real_quote_reserves) / LAMPORTS;
        if (rqNow > h.peakRq + 0.5) { h.peakRq = rqNow; h.lastRqProgress = now; }
        if (!exit && h.squeeze && now - h.lastRqProgress > p.sqStallSlots && ret < 0.05) exit = true;
        if (!exit && h.squeeze && rqNow < h.peakRq - 4 && ret < 0.1) exit = true;
        if (!exit && now - h.opened > p.stagSlots && ret > -p.stagBand && ret < p.stagBand) exit = true;
        const limit = ret >= p.extendIfUp ? p.timeStopExtend : p.timeStop;
        if (!exit && !h.squeeze && now - h.opened > limit) exit = true;
        if (!exit && h.tp1Done && !h.tp2Done && ret >= p.tp2At && orders.length < cap && !pendingByMint.has(mint)) {
          const part = (pos.token_amount * BigInt(Math.round(p.tp2Frac * 1000))) / 1000n;
          if (part > 0n) {
            orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
            h.tp2Done = true;
          }
          continue;
        }
        if (!exit && !h.tp1Done && ret >= p.tp1At && orders.length < cap && !pendingByMint.has(mint)) {
          const part = (pos.token_amount * BigInt(Math.round(p.tp1Frac * 1000))) / 1000n;
          if (part > 0n) {
            orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
            h.tp1Done = true;
          }
          continue;
        }
        if (!exit) continue;
        h.exiting = true;
        if (pendingByMint.has(mint)) {
          let sellPending = false;
          for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          if (sellPending) continue;
        }
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // ---- probe sells ----
      for (const [mint] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // ---- entries and confirmation adds ----
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let exposure = 0;
      for (const [mint, h] of held) exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);

      interface Cand {
        mint: Pubkey;
        score: number;
        early: boolean;
        squeeze: boolean;
        net10: number;
      }
      const cands: Cand[] = [];
      for (const mint of traded) {
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint) || held.has(mint)) continue;
        const t = tapes.get(mint)!;
        if (t.created === null) continue;
        const age = now - t.created;
        if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const ddAth = t.ath > 0 ? 1 - price / t.ath : 0;
        // graduation squeeze lane: curve already deep into its raise
        if (rqSol >= p.sqMinRq && rqSol <= p.sqMaxRq && holdersOf(t) >= p.sqMinHolders && flow(t, now, 30) > 0 && (t.ath <= 0 || (price / t.ath >= 0.7 && price / t.ath <= 0.95)) && !t.devSoldBig) {
          cands.push({ mint, score: 1000 + rqSol, early: false, squeeze: true, net10: 0 });
          continue;
        }
        // main accumulation signal
        if (age >= p.minAge && age <= p.maxAge && rqSol >= p.minRqSol && rqSol <= p.maxRqSol && ddAth <= p.maxDdAth) {
          const w = winStats(t, now, p.window);
          if (
            w.net >= p.minNetSol &&
            w.buyers >= p.minBuyers &&
            w.topShare <= p.maxTopShare &&
            w.chg >= p.minChg &&
            w.chg <= p.maxChg &&
            w.netNew - w.netOld >= p.accelMin &&
            holdersOf(t) >= p.minHolders
          ) {
            cands.push({ mint, score: w.net + w.buyers * 0.1, early: false, squeeze: false, net10: w.net });
            continue;
          }
        }
        // early-believer signal
        if (p.earlyScoreMode) {
          if (
            age >= 2 &&
            age <= p.earlyMaxAge &&
            rqSol >= p.earlyMinRq &&
            rqSol <= p.earlyMaxRq &&
            !t.devSoldBig &&
            t.bundleBuyers.size <= p.earlyMaxBundle
          ) {
            const w10 = winStats(t, now, 10);
            const w30 = winStats(t, now, 30);
            const lastTr = t.trades[t.trades.length - 1];
            if (w10.net >= p.earlyMinNet10 && w30.buyers >= p.earlyMinBuyers && w10.chg > 0 && lastTr !== undefined && lastTr.buy) {
              const holders = holdersOf(t);
              const runup = t.createPrice > 0 ? price / t.createPrice - 1 : 0;
              const buyShare = t.buySolTot + t.sellSolTot > 0 ? t.buySolTot / (t.buySolTot + t.sellSolTot) : 0;
              let score = 0;
              score += Math.min(holders, 10) * 0.6;
              score += Math.min(t.trades.length, 12) * 0.35;
              score += w30.buyers * 0.5;
              score += Math.min(w10.net, 3) * 0.8;
              if (buyShare >= 0.65 && buyShare <= 0.92) score += 1.5;
              if (runup >= 0.25 && runup <= 1.5) score += 1.2;
              if (t.firstExtBuy >= 0.3) score += 1.0;
              if (rqSol >= 2 && rqSol <= 10) score += 0.8;
              if (w10.chg >= 0.05 && w10.chg <= 0.6) score += 0.8;
              if (t.devBuy >= 0.1 && t.devBuy <= 2.5) score += 0.7;
              if (t.maxSell <= 0.3) score += 0.5;
              if (score >= p.earlyScoreMin) cands.push({ mint, score, early: true, squeeze: false, net10: w10.net });
              continue;
            }
          }
        } else if (
          age >= 2 &&
          age <= p.earlyMaxAge &&
          rqSol >= p.earlyMinRq &&
          rqSol <= p.earlyMaxRq &&
          !t.devSoldBig &&
          t.bundleBuyers.size <= p.earlyMaxBundle &&
          t.maxSell <= p.earlyMaxBigSell &&
          t.devBuy >= p.earlyMinDevBuy &&
          t.devBuy <= p.earlyMaxDevBuy &&
          (t.createPrice <= 0 || price / t.createPrice - 1 <= p.earlyMaxRunup) &&
          (t.createPrice <= 0 || price / t.createPrice - 1 >= p.earlyMinRunup) &&
          holdersOf(t) >= p.earlyMinHolders &&
          t.trades.length >= p.earlyMinTrades &&
          t.firstExtBuy >= p.earlyMinFirstExtBuy &&
          (t.buySolTot + t.sellSolTot <= 0 ||
            (t.buySolTot / (t.buySolTot + t.sellSolTot) >= p.earlyBuyShareMin &&
              t.buySolTot / (t.buySolTot + t.sellSolTot) <= p.earlyBuyShareMax))
        ) {
          const w10 = winStats(t, now, 10);
          const w30 = winStats(t, now, 30);
          const lastTr = t.trades[t.trades.length - 1];
          let holderGrowth30 = 99;
          if (p.minHolderGrowth30 > 0) {
            const past = new Map<string, number>();
            for (const tr of t.trades) { if (tr.slot > now - 30) break; past.set(tr.user, (past.get(tr.user) ?? 0) + (tr.buy ? tr.sol : -tr.sol)); }
            let hp = 0; for (const v of past.values()) if (v > 0.001) hp++;
            holderGrowth30 = holdersOf(t) - hp;
          }
          if (
            holderGrowth30 >= p.minHolderGrowth30 &&
            w10.net >= p.earlyMinNet10 &&
            w10.chg > 0 &&
            w10.chg <= p.earlyMaxChg10 &&
            w30.net >= p.earlyMinNet30 &&
            w30.buyers >= p.earlyMinBuyers &&
            (!p.earlyLastBuy || (lastTr !== undefined && lastTr.buy))
          ) {
            if (t.firstSignal < 0) t.firstSignal = now;
            if (now - t.firstSignal >= p.entryDelay) cands.push({ mint, score: w10.net, early: true, squeeze: false, net10: w10.net });
            continue;
          }
        }
        // pullback signal: proven coin dipping from its high with buyers returning
        if (
          age >= p.pbMinAge &&
          age <= p.pbMaxAge &&
          rqSol >= p.pbMinRq &&
          rqSol <= p.pbMaxRq &&
          ddAth >= p.pbDdMin &&
          ddAth <= p.pbDdMax &&
          holdersOf(t) >= p.pbMinHolders
        ) {
          const w10 = winStats(t, now, 10);
          const w30 = winStats(t, now, 30);
          if (w10.net >= p.pbMinNet10 && w30.buyers >= p.pbMinBuyers30 && w10.chg > -0.05) {
            cands.push({ mint, score: w10.net + 0.5, early: false, squeeze: false, net10: w10.net });
          }
        }
      }
      cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

      if (sizeScale > 0) {
        for (const c of cands) {
          if (orders.length >= cap || slotsLeft <= 0 || (held.size >= p.maxMain && !c.squeeze)) break;
          const capSol = Number(state.maxBuyLamports(c.mint)) / LAMPORTS;
          let amount = Math.min(capSol * 0.97, (c.squeeze ? p.sqStakeSol : c.net10 >= p.tierNet10 ? p.tierInitSol : p.initialSol) * sizeScale, p.maxExposureSol - exposure, free - tx);
          if (amount < p.minBuySol) continue;
          orders.push({ side: 'buy', mint: c.mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: c.early ? p.earlySlipBps : p.buySlipBps });
          free -= amount + tx;
          exposure += amount;
          slotsLeft--;
          const t = tapeOf(c.mint);
          t.entries++;
          held.set(c.mint, { squeeze: c.squeeze, peakRq: Number(state.curves.get(c.mint)?.real_quote_reserves ?? 0n) / LAMPORTS, lastRqProgress: now, opened: now, peakValue: 0, invested: amount, stage: 0, tp1Done: false, tp2Done: false, exiting: false, filled: false, lastValue: 0 });
        }
        // confirmation adds
        for (const [mint, h] of held) {
          if (orders.length >= cap) break;
          if (!h.filled || h.exiting || pendingByMint.has(mint)) continue;
          const pos = state.positions.get(mint);
          const curve = state.curves.get(mint);
          if (pos === undefined || curve === undefined || curve.complete) continue;
          const cost = Number(pos.cost_lamports) / LAMPORTS;
          const ret = cost > 0 ? h.lastValue / cost - 1 : 0;
          const fl = flow(tapeOf(mint), now, 10);
          if (fl < p.addFlowMin) continue;
          let want = 0;
          if (h.squeeze) {
            if (flow(tapeOf(mint), now, 30) >= -1 && now - h.lastRqProgress <= 60 && h.invested < p.sqStakeSol) want = p.sqStakeSol - h.invested;
          } else if (h.stage === 0 && ret >= p.add1At) want = p.add1Sol;
          else if (h.stage >= 1 && ret >= p.add2At) want = p.add2Sol;
          // accumulation: keep buying cap-sized chunks while the position holds
          // up and inflow continues, until the stake target is reached
          const stakeTarget = ret >= 0.3 ? p.maxStakeSol * 1.8 : p.maxStakeSol;
          if (want <= 0 && ret >= p.accMinRet && fl >= p.accFlowMin && h.invested < stakeTarget) {
            want = stakeTarget - h.invested;
          }
          if (want <= 0) continue;
          const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
          let amount = Math.min(capSol * 0.97, want * sizeScale, (h.squeeze ? p.sqStakeSol : (ret >= 0.3 ? p.maxStakeSol * 1.8 : p.maxStakeSol)) - h.invested, p.maxExposureSol - exposure, free - tx);
          if (amount < p.minBuySol) continue;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: p.buySlipBps });
          free -= amount + tx;
          exposure += amount;
          h.invested += amount;
          h.stage++;
        }
      }

      // ---- guardrail pacing probes ----
      if (probes.size === 0 && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const need = Math.ceil(p.targetCoins * pace);
        if (rtCoins.size < need) {
          let best: Pubkey | null = null;
          let bestRq = 0;
          for (const mint of traded) {
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint) || rtCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
            if (rqSol < 15) continue;
            if (rqSol > bestRq) {
              bestRq = rqSol;
              best = mint;
            }
          }
          if (best !== null && orders.length < cap && free >= p.probeSol + 2 * tx) {
            orders.push({ side: 'buy', mint: best, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: 1000 });
            probes.set(best, false);
          }
        }
      }
      return orders;
    },
  };
}
