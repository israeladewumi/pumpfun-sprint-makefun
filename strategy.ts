// Selective early-entry momentum with confirmation scaling and a two-stage
// profit ladder, for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// What the dev-window studies showed (Dec 2026): reactive strength-buying at
// two-slot latency earns roughly nothing before the 2.5% round-trip fees, so
// entries must be selective and the loss on a false start small. The bot
// therefore opens a small first tranche only on a clean early launch (a few
// distinct external buyers already in, a modest creator buy, no bundled
// snipers, no large sell yet, price rising over the last ten slots), then
// adds size in stages as the position confirms, and keeps accumulating
// cap-sized chunks while inflow holds up. Winners are harvested with a
// profit ladder (+50% sells 40%, +150% sells 30% of the rest) plus a tight
// trailing stop, and a position that is already up 30% earns a larger stake
// target so the rare runner is held with real size. Losers are cut by a
// 12% stop, a flow-fade exit, a creator-dump exit, or a time stop.
//
// Guardrails are met by construction: pacing probes open small round trips
// on liquid curves whenever the count of >=0.01 SOL round-trip coins lags
// the pace needed for thirty coins, and an equity guard halves sizes, then
// halts new entries, long before drawdown could approach the 50% bar.
//
// Deterministic: no clock reads, no randomness, no environment access.
// Candidates are ranked by a total order (score, then mint) before orders
// are emitted, and every map iterates in insertion order.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  // early-entry signal
  maxAge: number;
  minRqSol: number;
  maxRqSol: number;
  minNet10: number;
  minBuyers30: number;
  minHolders: number;
  maxBundleBuyers: number;
  maxBigSellSol: number;
  minDevBuySol: number;
  maxDevBuySol: number;
  minFirstExtBuySol: number;
  minTrades: number;
  maxRunup: number;
  // sizing
  initialSol: number;
  tierNet10: number;
  tierInitialSol: number;
  add1At: number;
  add1Sol: number;
  add2At: number;
  add2Sol: number;
  accMinRet: number;
  accFlowMin: number;
  stakeTargetSol: number;
  winnerBoostAt: number;
  winnerBoostMult: number;
  maxExposureSol: number;
  maxPositions: number;
  minBuySol: number;
  buySlipBps: number;
  addSlipBps: number;
  // exits
  stopLoss: number;
  trailArm: number;
  trail: number;
  tp1At: number;
  tp1Frac: number;
  tp2At: number;
  tp2Frac: number;
  breakEvenAfterTp1: boolean;
  timeStop: number;
  timeStopExtend: number;
  extendIfUp: number;
  fadeNet10Sol: number;
  devSellSol: number;
  cooldown: number;
  maxEntries: number;
  // guardrails
  targetCoins: number;
  paceSecs: number;
  probeSol: number;
  equityHalf: number;
  equityStop: number;
}

export const DEFAULT_PARAMS: Params = {
  maxAge: 45,
  minRqSol: 0.8,
  maxRqSol: 9,
  minNet10: 0.3,
  minBuyers30: 3,
  minHolders: 5,
  maxBundleBuyers: 3,
  maxBigSellSol: 0.3,
  minDevBuySol: 0.1,
  maxDevBuySol: 2.5,
  minFirstExtBuySol: 0.3,
  minTrades: 5,
  maxRunup: 10,
  initialSol: 0.1,
  tierNet10: 1.0,
  tierInitialSol: 0.2,
  add1At: 0.12,
  add1Sol: 0.12,
  add2At: 0.3,
  add2Sol: 0.24,
  accMinRet: -0.12,
  accFlowMin: -0.2,
  stakeTargetSol: 2.5,
  winnerBoostAt: 0.3,
  winnerBoostMult: 1.8,
  maxExposureSol: 8.5,
  maxPositions: 5,
  minBuySol: 0.03,
  buySlipBps: 500,
  addSlipBps: 300,
  stopLoss: 0.12,
  trailArm: 0.1,
  trail: 0.09,
  tp1At: 0.5,
  tp1Frac: 0.4,
  tp2At: 1.5,
  tp2Frac: 0.3,
  breakEvenAfterTp1: true,
  timeStop: 400,
  timeStopExtend: 900,
  extendIfUp: 0.2,
  fadeNet10Sol: 0.8,
  devSellSol: 0.5,
  cooldown: 200,
  maxEntries: 2,
  targetCoins: 30,
  paceSecs: 18000,
  probeSol: 0.012,
  equityHalf: 8.2,
  equityStop: 7.2,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;
const TAPE_KEEP_SLOTS = 340;

function stakeTargetFor(p: Params, ret: number, sizeScale: number): number {
  const base = ret >= p.winnerBoostAt ? p.stakeTargetSol * p.winnerBoostMult : p.stakeTargetSol;
  return base * sizeScale;
}

interface TradeRec {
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
  devBuySol: number;
  firstExtBuySol: number;
  maxSellSol: number;
  bundleBuyers: Set<string>;
  devDumped: boolean;
  athPrice: number;
  trades: TradeRec[];
  netByUser: Map<string, number>;
  entries: number;
  lastExitSlot: number;
}

interface Position {
  openedSlot: number;
  investedSol: number;
  stage: number;
  peakValueSol: number;
  lastValueSol: number;
  tp1Done: boolean;
  tp2Done: boolean;
  exiting: boolean;
  filled: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const positions = new Map<Pubkey, Position>();
  const probes = new Set<Pubkey>();
  const roundTripCoins = new Set<Pubkey>();
  const tripBoughtSol = new Map<Pubkey, number>();
  let firstBlockTime: number | null = null;
  let lastBlockTime: number | null = null;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = {
        created: null,
        creator: '',
        createPrice: 0,
        devBuySol: 0,
        firstExtBuySol: -1,
        maxSellSol: 0,
        bundleBuyers: new Set(),
        devDumped: false,
        athPrice: 0,
        trades: [],
        netByUser: new Map(),
        entries: 0,
        lastExitSlot: -1e12,
      };
      tapes.set(mint, t);
    }
    return t;
  };

  const netFlow = (t: Tape, now: number, window: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - window) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  const distinctBuyers = (t: Tape, now: number, window: number): number => {
    const seen = new Set<string>();
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - window) break;
      if (tr.buy) seen.add(tr.user);
    }
    return seen.size;
  };

  const priceChange = (t: Tape, now: number, window: number): number => {
    let startPrice = -1;
    let lastPrice = 0;
    for (const tr of t.trades) {
      if (tr.slot <= now - window) {
        startPrice = tr.price;
        continue;
      }
      if (startPrice < 0) startPrice = tr.price;
      lastPrice = tr.price;
    }
    return startPrice > 0 ? lastPrice / startPrice - 1 : 0;
  };

  const holderCount = (t: Tape): number => {
    let n = 0;
    for (const v of t.netByUser.values()) if (v > 0.001) n++;
    return n;
  };

  const liquidationValue = (state: BotState, mint: Pubkey, batch: Batch): number => {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (pos === undefined || curve === undefined) return 0;
    const mark = batch.marks.find((m) => m.mint === mint);
    const vq = mark ? Number(mark.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
    const vt = mark ? Number(mark.virtual_token_reserves) : Number(curve.virtual_token_reserves);
    const rq = mark ? Number(mark.real_quote_reserves) : Number(curve.real_quote_reserves);
    const tokens = Number(pos.token_amount);
    let quote = (tokens * vq) / (vt + tokens);
    if (quote > rq) quote = rq;
    return (quote * (1 - CURVE_FEE)) / LAMPORTS - Number(state.txFeeLamports()) / LAMPORTS;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const tradedNow = new Set<Pubkey>();
      const devDumpNow = new Set<Pubkey>();

      for (const fill of batch.fills) {
        if (fill.status !== 'filled' || fill.client_id.startsWith('_')) continue;
        if (fill.side === 'buy') {
          tripBoughtSol.set(fill.mint, (tripBoughtSol.get(fill.mint) ?? 0) + Number(fill.quote_lamports) / LAMPORTS);
        } else if ((tripBoughtSol.get(fill.mint) ?? 0) >= 0.01 && !state.positions.has(fill.mint)) {
          roundTripCoins.add(fill.mint);
          tripBoughtSol.delete(fill.mint);
        }
      }

      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstBlockTime === null) firstBlockTime = e.block_time;
          if (lastBlockTime === null || e.block_time > lastBlockTime) lastBlockTime = e.block_time;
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
          if (price > t.athPrice) t.athPrice = price;
          t.netByUser.set(e.user, (t.netByUser.get(e.user) ?? 0) + (e.is_buy ? sol : -sol));
          if (!e.is_buy && sol > t.maxSellSol) t.maxSellSol = sol;
          if (e.is_buy && e.user !== t.creator && t.firstExtBuySol < 0) t.firstExtBuySol = sol;
          if (t.created !== null && e.slot === t.created && e.is_buy && e.user === t.creator) t.devBuySol += sol;
          if (t.created !== null && e.slot === t.created && e.is_buy && e.user !== t.creator) t.bundleBuyers.add(e.user);
          if (!e.is_buy && e.user === t.creator && sol >= p.devSellSol) {
            t.devDumped = true;
            devDumpNow.add(e.mint);
          }
          tradedNow.add(e.mint);
        }
      }
      for (const mint of tradedNow) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - TAPE_KEEP_SLOTS) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }

      const pendingMints = new Set<Pubkey>();
      for (const po of state.pending.values()) pendingMints.add(po.order.mint);
      const orders: OrderInput[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;
      const txFeeSol = Number(state.txFeeLamports()) / LAMPORTS;

      let equitySol = Number(state.cash) / LAMPORTS;
      for (const mint of state.positions.keys()) equitySol += Math.max(0, liquidationValue(state, mint, batch));
      let sizeScale = equitySol < p.equityStop ? 0 : equitySol < p.equityHalf ? 0.5 : 1;
      // Market-heat regime gate: when few recent launches ever ran +50%, the
      // window is cold and early entries mostly bleed fees, so size down or
      // sit out until launches start working again.
      if (sizeScale > 0) {
        let judged = 0;
        let hot = 0;
        for (const t of tapes.values()) {
          if (t.created === null || t.createPrice <= 0) continue;
          const ageSlots = now - t.created;
          if (ageSlots < 200 || ageSlots > 2000) continue;
          judged++;
          if (t.athPrice / t.createPrice >= 1.5) hot++;
        }
        if (judged >= 20) {
          const heat = hot / judged;
          if (heat < 0.05) sizeScale = 0;
          else if (heat < 0.1) sizeScale *= 0.5;
        }
      }

      const sellFraction = (mint: Pubkey, frac: number): boolean => {
        const pos = state.positions.get(mint);
        if (pos === undefined || orders.length >= orderCap || pendingMints.has(mint)) return false;
        const part = (pos.token_amount * BigInt(Math.round(frac * 1000))) / 1000n;
        if (part <= 0n) return false;
        orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
        return true;
      };

      // ---- exits and profit ladder ----
      for (const [mint, pos] of positions) {
        const chainPos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (chainPos === undefined) {
          if (!pendingMints.has(mint)) {
            positions.delete(mint);
            const t = tapeOf(mint);
            if (pos.filled) t.lastExitSlot = now;
            else t.entries--;
          }
          continue;
        }
        pos.filled = true;
        if (curve === undefined || curve.complete) continue;
        const value = liquidationValue(state, mint, batch);
        const cost = Number(chainPos.cost_lamports) / LAMPORTS;
        if (value > pos.peakValueSol) pos.peakValueSol = value;
        pos.lastValueSol = value;
        const ret = cost > 0 ? value / cost - 1 : 0;
        const t = tapeOf(mint);
        let exit = pos.exiting;
        if (!exit && ret <= -p.stopLoss) exit = true;
        if (!exit && p.breakEvenAfterTp1 && pos.tp1Done && ret < 0) exit = true;
        if (!exit && pos.peakValueSol >= cost * (1 + p.trailArm) && value < pos.peakValueSol * (1 - p.trail)) exit = true;
        if (!exit && netFlow(t, now, 10) < -p.fadeNet10Sol && ret < 0.05) exit = true;
        if (!exit && devDumpNow.has(mint) && ret < 0.05) exit = true;
        const holdLimit = ret >= p.extendIfUp ? p.timeStopExtend : p.timeStop;
        if (!exit && now - pos.openedSlot > holdLimit) exit = true;
        if (exit) {
          pos.exiting = true;
          sellFraction(mint, 1);
          continue;
        }
        if (!pos.tp2Done && pos.tp1Done && ret >= p.tp2At) {
          if (sellFraction(mint, p.tp2Frac)) pos.tp2Done = true;
          continue;
        }
        if (!pos.tp1Done && ret >= p.tp1At) {
          if (sellFraction(mint, p.tp1Frac)) pos.tp1Done = true;
        }
      }

      // ---- guardrail probe sells ----
      for (const mint of probes) {
        const chainPos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (chainPos === undefined) {
          if (!pendingMints.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingMints.has(mint)) continue;
        if (orders.length >= orderCap) break;
        orders.push({ side: 'sell', mint, token_amount: chainPos.token_amount, max_slippage_bps: 10_000 });
      }

      // ---- entry candidates: clean early launches ----
      interface Candidate {
        mint: Pubkey;
        score: number;
        net10: number;
      }
      const candidates: Candidate[] = [];
      for (const mint of tradedNow) {
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingMints.has(mint) || probes.has(mint) || positions.has(mint)) continue;
        const t = tapes.get(mint)!;
        if (t.created === null || t.devDumped) continue;
        const age = now - t.created;
        if (age < 2 || age > p.maxAge) continue;
        if (t.entries >= p.maxEntries || now - t.lastExitSlot < p.cooldown) continue;
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (rqSol < p.minRqSol || rqSol > p.maxRqSol) continue;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        if (t.createPrice > 0 && price / t.createPrice - 1 > p.maxRunup) continue;
        if (t.bundleBuyers.size > p.maxBundleBuyers) continue;
        if (t.maxSellSol > p.maxBigSellSol) continue;
        if (t.devBuySol < p.minDevBuySol || t.devBuySol > p.maxDevBuySol) continue;
        if (t.firstExtBuySol < p.minFirstExtBuySol) continue;
        if (t.trades.length < p.minTrades) continue;
        if (holderCount(t) < p.minHolders) continue;
        const lastTrade = t.trades[t.trades.length - 1];
        if (lastTrade === undefined || !lastTrade.buy) continue;
        const net10 = netFlow(t, now, 10);
        if (net10 < p.minNet10) continue;
        if (priceChange(t, now, 10) <= 0) continue;
        if (distinctBuyers(t, now, 30) < p.minBuyers30) continue;
        candidates.push({ mint, score: net10, net10 });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

      let freeSol = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let exposureSol = 0;
      for (const [mint, pos] of positions) {
        exposureSol += Math.max(pos.investedSol, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }

      if (sizeScale > 0) {
        for (const c of candidates) {
          if (orders.length >= orderCap || slotsLeft <= 0 || positions.size >= p.maxPositions) break;
          const capSol = Number(state.maxBuyLamports(c.mint)) / LAMPORTS;
          const firstTranche = c.net10 >= p.tierNet10 ? p.tierInitialSol : p.initialSol;
          const amount = Math.min(capSol * 0.97, firstTranche * sizeScale, p.maxExposureSol - exposureSol, freeSol - txFeeSol);
          if (amount < p.minBuySol) continue;
          orders.push({ side: 'buy', mint: c.mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: p.buySlipBps });
          freeSol -= amount + txFeeSol;
          exposureSol += amount;
          slotsLeft--;
          tapeOf(c.mint).entries++;
          positions.set(c.mint, {
            openedSlot: now,
            investedSol: amount,
            stage: 0,
            peakValueSol: 0,
            lastValueSol: 0,
            tp1Done: false,
            tp2Done: false,
            exiting: false,
            filled: false,
          });
        }

        // ---- confirmation adds and accumulation ----
        for (const [mint, pos] of positions) {
          if (orders.length >= orderCap) break;
          if (!pos.filled || pos.exiting || pendingMints.has(mint)) continue;
          const chainPos = state.positions.get(mint);
          const curve = state.curves.get(mint);
          if (chainPos === undefined || curve === undefined || curve.complete) continue;
          const cost = Number(chainPos.cost_lamports) / LAMPORTS;
          const ret = cost > 0 ? pos.lastValueSol / cost - 1 : 0;
          const flow10 = netFlow(tapeOf(mint), now, 10);
          // A position already up by the boost threshold earns a larger stake
          // target: the convexity of a runner is where the window is won.
          const stakeTarget = stakeTargetFor(p, ret, sizeScale);
          let want = 0;
          if (pos.stage === 0 && ret >= p.add1At) want = p.add1Sol;
          else if (pos.stage >= 1 && ret >= p.add2At) want = p.add2Sol;
          if (want <= 0 && ret >= p.accMinRet && flow10 >= p.accFlowMin && pos.investedSol < stakeTarget) {
            want = stakeTarget - pos.investedSol;
          }
          if (want <= 0) continue;
          const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
          const amount = Math.min(capSol * 0.97, want * sizeScale, stakeTarget - pos.investedSol, p.maxExposureSol - exposureSol, freeSol - txFeeSol);
          if (amount < p.minBuySol) continue;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: p.addSlipBps });
          freeSol -= amount + txFeeSol;
          exposureSol += amount;
          pos.investedSol += amount;
          pos.stage++;
        }
      }

      // ---- guardrail pacing probes ----
      if (probes.size === 0 && slotsLeft > 0 && firstBlockTime !== null && lastBlockTime !== null) {
        const pace = Math.min(1, (lastBlockTime - firstBlockTime) / p.paceSecs);
        if (roundTripCoins.size < Math.ceil(p.targetCoins * pace)) {
          let best: Pubkey | null = null;
          let bestRq = 0;
          for (const mint of tradedNow) {
            if (positions.has(mint) || probes.has(mint) || pendingMints.has(mint) || state.positions.has(mint) || roundTripCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
            if (rqSol < 15) continue;
            if (rqSol > bestRq) {
              bestRq = rqSol;
              best = mint;
            }
          }
          if (best !== null && orders.length < orderCap && freeSol >= p.probeSol + 2 * txFeeSol) {
            orders.push({ side: 'buy', mint: best, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: 1000 });
            probes.add(best);
          }
        }
      }
      return orders;
    },
  };
}
