// Pump.fun 6H Paper Sprint entry strategy.
//
// Approach, in one paragraph: buying strength reactively on a bonding curve
// at two slots of latency gives back its gross edge to the roughly 2.5%
// round-trip curve fees, so this bot only pays for launches that already
// look clean. A first tranche goes in solely when a young curve shows
// several distinct outside buyers, a creator buy inside a sane band, at
// most a handful of same-slot bundled buyers, no outsized sell yet, a
// rising ten-slot price and a buy as the most recent print. Size then
// scales in two confirmation steps and keeps topping up in cap-sized
// chunks while inflow holds, toward a per-coin stake goal that grows once
// a trade is up 30%, because the window is won by holding the rare runner
// with real size. Profits come off on a ladder (+50% banks 40%, +150%
// banks 30% of what is left, stop to breakeven after the first rung) with
// a 9% trailing stop armed at +10%; losers leave through a 12% stop, a
// fading-flow exit, a creator-dump exit, or a slot-based time stop that
// only stretches for trades already up 20%.
//
// The minimum bar is handled structurally rather than by hope: whenever
// the count of coins with a 0.01 SOL round trip falls behind the pace
// needed for thirty such coins, a small probe round trip opens on the
// most liquid curve in the batch, and an equity guard halves stake sizes
// below 8.2 SOL of equity and stops new entries below 7.2 SOL, far ahead
// of the 50% drawdown cap. A market-heat check also stands the bot down
// when recent launches almost never ran +50%.
//
// Everything is deterministic: the batch stream is the only input, maps
// are walked in insertion order, and entry candidates are ordered by
// (score descending, mint ascending) before any order is emitted, so two
// runs over the same data produce byte-identical action logs.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  // Which young launches qualify for a first tranche.
  entryWindowSlots: number;
  rqFloorSol: number;
  rqCeilSol: number;
  net10FloorSol: number;
  buyers30Floor: number;
  holdersFloor: number;
  bundleBuyersCap: number;
  bigSellCeilSol: number;
  makerBuyFloorSol: number;
  makerBuyCeilSol: number;
  firstOutsideFloorSol: number;
  printsFloor: number;
  runupCeil: number;
  // How size is built once a trade is open.
  firstTrancheSol: number;
  tierNet10Sol: number;
  tierTrancheSol: number;
  confirm1Gain: number;
  confirm1Sol: number;
  confirm2Gain: number;
  confirm2Sol: number;
  accumGainFloor: number;
  accumFlowFloorSol: number;
  stakeGoalSol: number;
  boostGain: number;
  boostFactor: number;
  exposureCapSol: number;
  positionCap: number;
  buyFloorSol: number;
  entrySlipBps: number;
  topUpSlipBps: number;
  // When a trade is closed or trimmed.
  stopLossFrac: number;
  trailArmGain: number;
  trailFrac: number;
  rung1Gain: number;
  rung1Share: number;
  rung2Gain: number;
  rung2Share: number;
  guardBreakevenAfterRung1: boolean;
  holdSlotsBase: number;
  holdSlotsExtended: number;
  extendGain: number;
  fadeNet10CeilSol: number;
  makerDumpSol: number;
  reentryCooldownSlots: number;
  attemptsCap: number;
  // Minimum-bar pacing and the equity guard.
  roundTripGoal: number;
  paceHorizonSecs: number;
  probeBuySol: number;
  equityHalveSol: number;
  equityHaltSol: number;
}

export const DEFAULT_PARAMS: Params = {
  entryWindowSlots: 45,
  rqFloorSol: 0.8,
  rqCeilSol: 9,
  net10FloorSol: 0.3,
  buyers30Floor: 3,
  holdersFloor: 5,
  bundleBuyersCap: 3,
  bigSellCeilSol: 0.3,
  makerBuyFloorSol: 0.1,
  makerBuyCeilSol: 2.5,
  firstOutsideFloorSol: 0.3,
  printsFloor: 5,
  runupCeil: 10,
  firstTrancheSol: 0.1,
  tierNet10Sol: 1.0,
  tierTrancheSol: 0.2,
  confirm1Gain: 0.12,
  confirm1Sol: 0.12,
  confirm2Gain: 0.3,
  confirm2Sol: 0.24,
  accumGainFloor: -0.12,
  accumFlowFloorSol: -0.2,
  stakeGoalSol: 2.5,
  boostGain: 0.3,
  boostFactor: 1.8,
  exposureCapSol: 8.5,
  positionCap: 5,
  buyFloorSol: 0.03,
  entrySlipBps: 500,
  topUpSlipBps: 300,
  stopLossFrac: 0.12,
  trailArmGain: 0.1,
  trailFrac: 0.09,
  rung1Gain: 0.5,
  rung1Share: 0.4,
  rung2Gain: 1.5,
  rung2Share: 0.3,
  guardBreakevenAfterRung1: true,
  holdSlotsBase: 400,
  holdSlotsExtended: 900,
  extendGain: 0.2,
  fadeNet10CeilSol: 0.8,
  makerDumpSol: 0.5,
  reentryCooldownSlots: 200,
  attemptsCap: 2,
  roundTripGoal: 30,
  paceHorizonSecs: 18000,
  probeBuySol: 0.012,
  equityHalveSol: 8.2,
  equityHaltSol: 7.2,
};

const LAMPORTS_PER_SOL = 1e9;
const CURVE_FEE_RATE = 0.0125;
const PRINT_RETENTION_SLOTS = 340;

// A trade that has already moved by the boost threshold is allowed a
// bigger stake goal: runners are convex, and that convexity is where a
// six-hour window is decided.
function stakeGoalFor(cfg: Params, gain: number, scale: number): number {
  const boosted = gain >= cfg.boostGain;
  const goal = boosted ? cfg.stakeGoalSol * cfg.boostFactor : cfg.stakeGoalSol;
  return goal * scale;
}

interface PrintRec {
  atSlot: number;
  isBuy: boolean;
  solAmt: number;
  wallet: string;
  px: number;
}

interface CoinRecord {
  bornSlot: number | null;
  maker: string;
  launchPx: number;
  makerBuySol: number;
  firstOutsideBuySol: number;
  largestSellSol: number;
  createSlotBuyers: Set<string>;
  makerDumped: boolean;
  peakPx: number;
  prints: PrintRec[];
  netPerWallet: Map<string, number>;
  attempts: number;
  lastExitAt: number;
}

interface OpenTrade {
  entrySlot: number;
  spentSol: number;
  rung: number;
  peakSol: number;
  markSol: number;
  rung1Taken: boolean;
  rung2Taken: boolean;
  closing: boolean;
  confirmed: boolean;
}

export function createStrategy(cfg: Params = DEFAULT_PARAMS): Bot {
  const records = new Map<Pubkey, CoinRecord>();
  const openTrades = new Map<Pubkey, OpenTrade>();
  const probeMints = new Set<Pubkey>();
  const bankedRoundTrips = new Set<Pubkey>();
  const tripSpendSol = new Map<Pubkey, number>();
  let firstSeenTime: number | null = null;
  let latestSeenTime: number | null = null;

  function recordFor(mint: Pubkey): CoinRecord {
    const existing = records.get(mint);
    if (existing !== undefined) return existing;
    const fresh: CoinRecord = {
      bornSlot: null,
      maker: '',
      launchPx: 0,
      makerBuySol: 0,
      firstOutsideBuySol: -1,
      largestSellSol: 0,
      createSlotBuyers: new Set<string>(),
      makerDumped: false,
      peakPx: 0,
      prints: [],
      netPerWallet: new Map<string, number>(),
      attempts: 0,
      lastExitAt: -1e12,
    };
    records.set(mint, fresh);
    return fresh;
  }

  // Signed SOL flow over the trailing span, accumulated newest print
  // first so the floating-point sum is reproducible run to run.
  function windowNet(rec: CoinRecord, nowSlot: number, spanSlots: number): number {
    let total = 0;
    let idx = rec.prints.length - 1;
    while (idx >= 0) {
      const print = rec.prints[idx]!;
      if (print.atSlot <= nowSlot - spanSlots) break;
      total += print.isBuy ? print.solAmt : -print.solAmt;
      idx -= 1;
    }
    return total;
  }

  function buyerBreadth(rec: CoinRecord, nowSlot: number, spanSlots: number): number {
    const wallets = new Set<string>();
    let idx = rec.prints.length - 1;
    while (idx >= 0) {
      const print = rec.prints[idx]!;
      if (print.atSlot <= nowSlot - spanSlots) break;
      if (print.isBuy) wallets.add(print.wallet);
      idx -= 1;
    }
    return wallets.size;
  }

  // Price move across the span: anchored on the last print at or before
  // the span edge (or the first print inside it when there is none),
  // measured to the newest print inside the span.
  function windowMove(rec: CoinRecord, nowSlot: number, spanSlots: number): number {
    const edge = nowSlot - spanSlots;
    let anchorPx = -1;
    let latestPx = 0;
    let idx = 0;
    while (idx < rec.prints.length) {
      const print = rec.prints[idx]!;
      idx += 1;
      if (print.atSlot <= edge) {
        anchorPx = print.px;
        continue;
      }
      if (anchorPx < 0) anchorPx = print.px;
      latestPx = print.px;
    }
    return anchorPx > 0 ? latestPx / anchorPx - 1 : 0;
  }

  function holderBreadth(rec: CoinRecord): number {
    let count = 0;
    for (const net of rec.netPerWallet.values()) {
      if (net > 0.001) count += 1;
    }
    return count;
  }

  // Market-heat regime gate. Among launches old enough to judge (200 to
  // 2000 slots), count how many ever traded at 1.5x their launch price.
  // A window where almost none did is cold: early entries there mostly
  // bleed fees, so stand down entirely below 5% hot launches and halve
  // size below 10%. Fewer than twenty sampledCount launches is too thin a
  // sample to act on, so the incoming scale passes through unchanged.
  function heatAdjustedScale(baseScale: number, nowSlot: number): number {
    if (baseScale <= 0) return baseScale;
    let sampledCount = 0;
    let ranHot = 0;
    for (const rec of records.values()) {
      if (rec.bornSlot === null || rec.launchPx <= 0) continue;
      const ageSlots = nowSlot - rec.bornSlot;
      if (ageSlots < 200 || ageSlots > 2000) continue;
      sampledCount += 1;
      if (rec.peakPx / rec.launchPx >= 1.5) ranHot += 1;
    }
    if (sampledCount < 20) return baseScale;
    const heat = ranHot / sampledCount;
    if (heat < 0.05) return 0;
    if (heat < 0.1) return baseScale * 0.5;
    return baseScale;
  }

  // What selling the whole position right now would net, in SOL: curve
  // quote for the token amount, capped at real reserves, less the curve
  // fee and one transaction fee.
  function exitValueSol(state: BotState, mint: Pubkey, batch: Batch): number {
    const held = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (held === undefined || curve === undefined) return 0;
    let mark: Batch['marks'][number] | undefined;
    for (const candidate of batch.marks) {
      if (candidate.mint === mint) {
        mark = candidate;
        break;
      }
    }
    const vQuote = mark ? Number(mark.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
    const vToken = mark ? Number(mark.virtual_token_reserves) : Number(curve.virtual_token_reserves);
    const rQuote = mark ? Number(mark.real_quote_reserves) : Number(curve.real_quote_reserves);
    const tokenAmt = Number(held.token_amount);
    let grossQuote = (tokenAmt * vQuote) / (vToken + tokenAmt);
    if (grossQuote > rQuote) grossQuote = rQuote;
    const feeSol = Number(state.txFeeLamports()) / LAMPORTS_PER_SOL;
    return (grossQuote * (1 - CURVE_FEE_RATE)) / LAMPORTS_PER_SOL - feeSol;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const nowSlot = batch.slot;
      const tradedThisBatch = new Set<Pubkey>();
      const makerDumpedThisBatch = new Set<Pubkey>();

      // Round-trip bookkeeping from our own fills: a coin counts once a
      // sell lands after at least 0.01 SOL of buys and nothing is left
      // held on it.
      for (const fill of batch.fills) {
        if (fill.status !== 'filled' || fill.client_id.startsWith('_')) continue;
        if (fill.side === 'buy') {
          const before = tripSpendSol.get(fill.mint) ?? 0;
          tripSpendSol.set(fill.mint, before + Number(fill.quote_lamports) / LAMPORTS_PER_SOL);
          continue;
        }
        const spent = tripSpendSol.get(fill.mint) ?? 0;
        if (spent >= 0.01 && !state.positions.has(fill.mint)) {
          bankedRoundTrips.add(fill.mint);
          tripSpendSol.delete(fill.mint);
        }
      }

      for (const event of batch.events) {
        if (event.block_time !== null) {
          if (firstSeenTime === null) firstSeenTime = event.block_time;
          if (latestSeenTime === null || event.block_time > latestSeenTime) {
            latestSeenTime = event.block_time;
          }
        }
        switch (event.event) {
          case 'CreateEvent': {
            const rec = recordFor(event.mint);
            rec.bornSlot = event.slot;
            rec.maker = event.creator;
            rec.launchPx =
              Number(event.virtual_quote_reserves) / Number(event.virtual_token_reserves);
            break;
          }
          case 'TradeEvent': {
            const rec = recordFor(event.mint);
            const solAmt = Number(event.sol_amount) / LAMPORTS_PER_SOL;
            const px =
              Number(event.virtual_quote_reserves) / Number(event.virtual_token_reserves);
            rec.prints.push({
              atSlot: event.slot,
              isBuy: event.is_buy,
              solAmt,
              wallet: event.user,
              px,
            });
            if (px > rec.peakPx) rec.peakPx = px;
            const walletNet = rec.netPerWallet.get(event.user) ?? 0;
            rec.netPerWallet.set(event.user, walletNet + (event.is_buy ? solAmt : -solAmt));
            if (!event.is_buy && solAmt > rec.largestSellSol) rec.largestSellSol = solAmt;
            if (event.is_buy && event.user !== rec.maker && rec.firstOutsideBuySol < 0) {
              rec.firstOutsideBuySol = solAmt;
            }
            const inCreateSlot = rec.bornSlot !== null && event.slot === rec.bornSlot;
            if (inCreateSlot && event.is_buy && event.user === rec.maker) {
              rec.makerBuySol += solAmt;
            }
            if (inCreateSlot && event.is_buy && event.user !== rec.maker) {
              rec.createSlotBuyers.add(event.user);
            }
            if (!event.is_buy && event.user === rec.maker && solAmt >= cfg.makerDumpSol) {
              rec.makerDumped = true;
              makerDumpedThisBatch.add(event.mint);
            }
            tradedThisBatch.add(event.mint);
            break;
          }
          default:
            break;
        }
      }

      // Drop prints older than the retention horizon on coins that
      // traded this batch; every window the strategy reads is far
      // shorter than the horizon.
      for (const mint of tradedThisBatch) {
        const rec = records.get(mint)!;
        let stale = 0;
        while (stale < rec.prints.length && rec.prints[stale]!.atSlot <= nowSlot - PRINT_RETENTION_SLOTS) {
          stale += 1;
        }
        if (stale > 0) rec.prints.splice(0, stale);
      }

      const pendingMints = new Set<Pubkey>();
      for (const pending of state.pending.values()) pendingMints.add(pending.order.mint);
      const batchOrders: OrderInput[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;
      const txFeeSol = Number(state.txFeeLamports()) / LAMPORTS_PER_SOL;

      // Equity for the drawdown guard: cash plus what every open
      // position would realise if sold now.
      let equitySol = Number(state.cash) / LAMPORTS_PER_SOL;
      for (const mint of state.positions.keys()) {
        equitySol += Math.max(0, exitValueSol(state, mint, batch));
      }
      let sizeScale = equitySol < cfg.equityHaltSol ? 0 : equitySol < cfg.equityHalveSol ? 0.5 : 1;
      sizeScale = heatAdjustedScale(sizeScale, nowSlot);

      // Sell a share of a held position, in thousandths of the token
      // balance. Returns false when the sell cannot be placed.
      function trimPosition(mint: Pubkey, share: number): boolean {
        const held = state.positions.get(mint);
        if (held === undefined || batchOrders.length >= orderCap || pendingMints.has(mint)) {
          return false;
        }
        const part = (held.token_amount * BigInt(Math.round(share * 1000))) / 1000n;
        if (part <= 0n) return false;
        batchOrders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
        return true;
      }

      // ---- exits and the profit ladder ----
      for (const [mint, trade] of openTrades) {
        const held = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (held === undefined) {
          if (!pendingMints.has(mint)) {
            openTrades.delete(mint);
            const rec = recordFor(mint);
            if (trade.confirmed) rec.lastExitAt = nowSlot;
            else rec.attempts -= 1;
          }
          continue;
        }
        trade.confirmed = true;
        if (curve === undefined || curve.complete) continue;
        const valueSol = exitValueSol(state, mint, batch);
        const costSol = Number(held.cost_lamports) / LAMPORTS_PER_SOL;
        if (valueSol > trade.peakSol) trade.peakSol = valueSol;
        trade.markSol = valueSol;
        const gain = costSol > 0 ? valueSol / costSol - 1 : 0;
        const rec = recordFor(mint);

        let closeOut = trade.closing;
        if (!closeOut && gain <= -cfg.stopLossFrac) closeOut = true;
        if (!closeOut && cfg.guardBreakevenAfterRung1 && trade.rung1Taken && gain < 0) {
          closeOut = true;
        }
        const trailArmed = trade.peakSol >= costSol * (1 + cfg.trailArmGain);
        if (!closeOut && trailArmed && valueSol < trade.peakSol * (1 - cfg.trailFrac)) {
          closeOut = true;
        }
        if (!closeOut && windowNet(rec, nowSlot, 10) < -cfg.fadeNet10CeilSol && gain < 0.05) {
          closeOut = true;
        }
        if (!closeOut && makerDumpedThisBatch.has(mint) && gain < 0.05) closeOut = true;
        const holdLimit = gain >= cfg.extendGain ? cfg.holdSlotsExtended : cfg.holdSlotsBase;
        if (!closeOut && nowSlot - trade.entrySlot > holdLimit) closeOut = true;

        if (closeOut) {
          trade.closing = true;
          trimPosition(mint, 1);
          continue;
        }
        if (!trade.rung2Taken && trade.rung1Taken && gain >= cfg.rung2Gain) {
          if (trimPosition(mint, cfg.rung2Share)) trade.rung2Taken = true;
          continue;
        }
        if (!trade.rung1Taken && gain >= cfg.rung1Gain) {
          if (trimPosition(mint, cfg.rung1Share)) trade.rung1Taken = true;
        }
      }

      // ---- probe sells: close any pacing probe that filled ----
      for (const mint of probeMints) {
        const held = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (held === undefined) {
          if (!pendingMints.has(mint)) probeMints.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingMints.has(mint)) continue;
        if (batchOrders.length >= orderCap) break;
        batchOrders.push({ side: 'sell', mint, token_amount: held.token_amount, max_slippage_bps: 10_000 });
      }

      // ---- screen this batch's trades for clean early launches ----
      interface EntryCandidate {
        mint: Pubkey;
        score: number;
        net10: number;
      }

      function screenCandidate(mint: Pubkey): EntryCandidate | null {
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) return null;
        if (pendingMints.has(mint) || probeMints.has(mint) || openTrades.has(mint)) return null;
        const rec = records.get(mint)!;
        if (rec.bornSlot === null || rec.makerDumped) return null;
        const ageSlots = nowSlot - rec.bornSlot;
        if (ageSlots < 2 || ageSlots > cfg.entryWindowSlots) return null;
        if (rec.attempts >= cfg.attemptsCap) return null;
        if (nowSlot - rec.lastExitAt < cfg.reentryCooldownSlots) return null;
        const realQuoteSol = Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;
        if (realQuoteSol < cfg.rqFloorSol || realQuoteSol > cfg.rqCeilSol) return null;
        const px = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        if (rec.launchPx > 0 && px / rec.launchPx - 1 > cfg.runupCeil) return null;
        if (rec.createSlotBuyers.size > cfg.bundleBuyersCap) return null;
        if (rec.largestSellSol > cfg.bigSellCeilSol) return null;
        if (rec.makerBuySol < cfg.makerBuyFloorSol || rec.makerBuySol > cfg.makerBuyCeilSol) {
          return null;
        }
        if (rec.firstOutsideBuySol < cfg.firstOutsideFloorSol) return null;
        if (rec.prints.length < cfg.printsFloor) return null;
        if (holderBreadth(rec) < cfg.holdersFloor) return null;
        const newestPrint = rec.prints[rec.prints.length - 1];
        if (newestPrint === undefined || !newestPrint.isBuy) return null;
        const net10 = windowNet(rec, nowSlot, 10);
        if (net10 < cfg.net10FloorSol) return null;
        if (windowMove(rec, nowSlot, 10) <= 0) return null;
        if (buyerBreadth(rec, nowSlot, 30) < cfg.buyers30Floor) return null;
        return { mint, score: net10, net10 };
      }

      const candidates: EntryCandidate[] = [];
      for (const mint of tradedThisBatch) {
        const screened = screenCandidate(mint);
        if (screened !== null) candidates.push(screened);
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

      let freeSol = Number(state.freeCashLamports()) / LAMPORTS_PER_SOL;
      let positionSlotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
      let exposureSol = 0;
      for (const [mint, trade] of openTrades) {
        const chainCost = Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS_PER_SOL;
        exposureSol += Math.max(trade.spentSol, chainCost);
      }

      if (sizeScale > 0) {
        // ---- first tranches, best candidate first ----
        for (const candidate of candidates) {
          if (batchOrders.length >= orderCap || positionSlotsFree <= 0 || openTrades.size >= cfg.positionCap) {
            break;
          }
          const capSol = Number(state.maxBuyLamports(candidate.mint)) / LAMPORTS_PER_SOL;
          const tranche =
            candidate.net10 >= cfg.tierNet10Sol ? cfg.tierTrancheSol : cfg.firstTrancheSol;
          const amount = Math.min(
            capSol * 0.97,
            tranche * sizeScale,
            cfg.exposureCapSol - exposureSol,
            freeSol - txFeeSol,
          );
          if (amount < cfg.buyFloorSol) continue;
          batchOrders.push({
            side: 'buy',
            mint: candidate.mint,
            quote_lamports: BigInt(Math.floor(amount * LAMPORTS_PER_SOL)),
            max_slippage_bps: cfg.entrySlipBps,
          });
          freeSol -= amount + txFeeSol;
          exposureSol += amount;
          positionSlotsFree -= 1;
          recordFor(candidate.mint).attempts += 1;
          openTrades.set(candidate.mint, {
            entrySlot: nowSlot,
            spentSol: amount,
            rung: 0,
            peakSol: 0,
            markSol: 0,
            rung1Taken: false,
            rung2Taken: false,
            closing: false,
            confirmed: false,
          });
        }

        // ---- confirmation adds and steady accumulation ----
        for (const [mint, trade] of openTrades) {
          if (batchOrders.length >= orderCap) break;
          if (!trade.confirmed || trade.closing || pendingMints.has(mint)) continue;
          const held = state.positions.get(mint);
          const curve = state.curves.get(mint);
          if (held === undefined || curve === undefined || curve.complete) continue;
          const costSol = Number(held.cost_lamports) / LAMPORTS_PER_SOL;
          const gain = costSol > 0 ? trade.markSol / costSol - 1 : 0;
          const flow10 = windowNet(recordFor(mint), nowSlot, 10);
          const stakeGoal = stakeGoalFor(cfg, gain, sizeScale);

          let desired = 0;
          if (trade.rung === 0 && gain >= cfg.confirm1Gain) desired = cfg.confirm1Sol;
          else if (trade.rung >= 1 && gain >= cfg.confirm2Gain) desired = cfg.confirm2Sol;
          const accumulating =
            desired <= 0 &&
            gain >= cfg.accumGainFloor &&
            flow10 >= cfg.accumFlowFloorSol &&
            trade.spentSol < stakeGoal;
          if (accumulating) desired = stakeGoal - trade.spentSol;
          if (desired <= 0) continue;

          const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS_PER_SOL;
          const amount = Math.min(
            capSol * 0.97,
            desired * sizeScale,
            stakeGoal - trade.spentSol,
            cfg.exposureCapSol - exposureSol,
            freeSol - txFeeSol,
          );
          if (amount < cfg.buyFloorSol) continue;
          batchOrders.push({
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.floor(amount * LAMPORTS_PER_SOL)),
            max_slippage_bps: cfg.topUpSlipBps,
          });
          freeSol -= amount + txFeeSol;
          exposureSol += amount;
          trade.spentSol += amount;
          trade.rung += 1;
        }
      }

      // ---- pacing probes for the round-trip bar ----
      // The probe target is the most liquid curve that traded this
      // batch (real reserves of at least 15 SOL) and is not already
      // held, probed, pending, or banked as a round trip. Ties keep
      // the earliest mint in batch order.
      function pickProbeMint(): Pubkey | null {
        let bestMint: Pubkey | null = null;
        let bestRqSol = 0;
        for (const mint of tradedThisBatch) {
          const blocked =
            openTrades.has(mint) ||
            probeMints.has(mint) ||
            pendingMints.has(mint) ||
            state.positions.has(mint) ||
            bankedRoundTrips.has(mint);
          if (blocked) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const realQuoteSol = Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;
          if (realQuoteSol < 15) continue;
          if (realQuoteSol > bestRqSol) {
            bestRqSol = realQuoteSol;
            bestMint = mint;
          }
        }
        return bestMint;
      }

      const pacingArmed =
        probeMints.size === 0 && positionSlotsFree > 0 && firstSeenTime !== null && latestSeenTime !== null;
      if (pacingArmed) {
        const elapsed = latestSeenTime! - firstSeenTime!;
        const pace = Math.min(1, elapsed / cfg.paceHorizonSecs);
        if (bankedRoundTrips.size < Math.ceil(cfg.roundTripGoal * pace)) {
          const bestMint = pickProbeMint();
          if (bestMint !== null && batchOrders.length < orderCap && freeSol >= cfg.probeBuySol + 2 * txFeeSol) {
            batchOrders.push({
              side: 'buy',
              mint: bestMint,
              quote_lamports: BigInt(Math.floor(cfg.probeBuySol * LAMPORTS_PER_SOL)),
              max_slippage_bps: 1000,
            });
            probeMints.add(bestMint);
          }
        }
      }
      return batchOrders;
    },
  };
}
