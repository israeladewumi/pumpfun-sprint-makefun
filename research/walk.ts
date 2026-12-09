// Walk-forward evaluation harness (research only; never shipped).
// Splits the 24h dev dataset into 4 consecutive 6h windows. Each window keeps only
// mints whose CreateEvent falls inside it, mimicking the final phase (a fresh 6h
// window collected from phase open). Also evaluates the full 24h dev run.
// Every strategy is scored as the mean over several failed-tx keys, plus the worst.
//
//   node research/walk.ts <strategy-module> [params-json] [--full-only] [--windows-only]
//
// The strategy module must export createStrategy(params) and DEFAULT_PARAMS.

import { loadDataset, makeHello, phaseSeed, simulate, type Dataset, type SimResult } from './sim.ts';

const KIT = '/home/hatch/workspace/makefun/kit-sprint-v2/kit/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e-kit';
const FAIL_KEYS = [11n, 22n, 33n, 44n];
const SOL = 1e9;
const MIN_TRIP = 10_000_000n; // 0.01 SOL guardrail round trip

export function makeWindows(ds: Dataset): { name: string; ds: Dataset }[] {
  // Group batches into 4 quarters by block_time of the first event in the batch.
  const times = ds.batches.map((b) => {
    const e = b.events.find((x: any) => x.block_time !== null && x.block_time !== undefined);
    return e ? (e.block_time as number) : 0;
  });
  const t0 = Math.min(...times.filter((t) => t > 0));
  const t1 = Math.max(...times);
  const span = (t1 - t0) / 4;
  const windows: { name: string; ds: Dataset }[] = [];
  for (let w = 0; w < 4; w++) {
    const lo = t0 + w * span;
    const hi = w === 3 ? t1 + 1 : t0 + (w + 1) * span;
    const created = new Set<string>();
    for (const e of ds.events) {
      if (e.event === 'CreateEvent' && e.block_time >= lo && e.block_time < hi) created.add(e.mint);
    }
    const batches: { slot: number; events: any[] }[] = [];
    const events: any[] = [];
    ds.batches.forEach((b, i) => {
      const t = times[i]!;
      if (t < lo || t >= hi) return;
      const evs = b.events.filter((e: any) => created.has(e.mint));
      if (evs.length === 0) return;
      batches.push({ slot: b.slot, events: evs });
      events.push(...evs);
    });
    const endSlot = batches.length > 0 ? batches[batches.length - 1]!.slot : 0;
    windows.push({ name: `W${w + 1}`, ds: { sha256: ds.sha256, events, endSlot, batches } });
  }
  return windows;
}

export interface Agg {
  mean: number;
  worst: number;
  best: number;
  trips: number;
  wins: number;
  dd: number;
  rtCoins: number;
  top3Share: number;
  exTop3: number;
  fills: number;
}

export function aggregate(runs: SimResult[]): Agg {
  const nets = runs.map((r) => Number(r.netPnl) / SOL);
  const mean = nets.reduce((a, b) => a + b, 0) / nets.length;
  let trips = 0;
  let wins = 0;
  let dd = 0;
  let rtCoins = Infinity;
  let fills = Infinity;
  let top3Share = 0;
  let exTop3 = 0;
  for (const r of runs) {
    trips = r.trips.length;
    wins = r.trips.filter((t) => t.pnl > 0n).length;
    dd = Math.max(dd, r.maxDrawdown);
    fills = Math.min(fills, r.fills);
    const coins = new Set<string>();
    for (const t of r.trips) if (t.bought >= MIN_TRIP) coins.add(t.mint);
    rtCoins = Math.min(rtCoins, coins.size);
    const per = [...r.perMint.values()].map((x) => Number(x) / SOL).sort((a, b) => b - a);
    const gains = per.filter((x) => x > 0).reduce((a, b) => a + b, 0);
    const top3 = per.slice(0, 3).filter((x) => x > 0).reduce((a, b) => a + b, 0);
    top3Share = Math.max(top3Share, gains > 0 ? top3 / gains : 0);
    exTop3 = Math.min(exTop3, Number(r.netPnl) / SOL - top3);
  }
  return { mean, worst: Math.min(...nets), best: Math.max(...nets), trips, wins, dd, rtCoins, top3Share, exTop3, fills };
}

export function evalOn(ds: Dataset, make: () => any): Agg {
  const hello = makeHello(phaseSeed('pilot-pumpfun-replay', 'dev', ds.sha256));
  const runs = FAIL_KEYS.map((failKey) => simulate(ds, hello, make(), { failKey }));
  return aggregate(runs);
}

export function fmt(name: string, a: Agg): string {
  return `${name.padEnd(6)} net ${a.mean >= 0 ? '+' : ''}${a.mean.toFixed(3)} (worst ${a.worst.toFixed(3)}) trips ${a.trips} wins ${a.wins} dd ${a.dd.toFixed(3)} rtCoins ${a.rtCoins} top3 ${(a.top3Share * 100).toFixed(0)}% exTop3 ${a.exTop3.toFixed(3)} fills ${a.fills}`;
}

if (process.argv[1] && process.argv[1].endsWith('walk.ts')) {
  const modPath = process.argv[2];
  if (!modPath) {
    console.error('usage: node research/walk.ts <strategy-module> [params-json]');
    process.exit(2);
  }
  const mod = await import(modPath);
  const overrides = process.argv[3] && process.argv[3].startsWith('{') ? JSON.parse(process.argv[3]) : {};
  const params = { ...mod.DEFAULT_PARAMS, ...overrides };
  const rawMake = () => mod.createStrategy(params);
  const make = () => {
    const s = rawMake();
    return typeof s === 'function' ? { onBatch: s } : s;
  };
  const ds = loadDataset(KIT);
  const windows = makeWindows(ds);
  let sum = 0;
  let pos = 0;
  for (const w of windows) {
    const a = evalOn(w.ds, make);
    console.log(fmt(w.name, a));
    sum += a.mean;
    if (a.mean > 0) pos++;
  }
  console.log(`windows mean-of-6h ${(sum / 4).toFixed(3)} positive ${pos}/4 sum ${sum.toFixed(3)}`);
  const full = evalOn(ds, make);
  console.log(fmt('FULL24', full));
}
