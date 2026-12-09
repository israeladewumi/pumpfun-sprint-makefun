// Held-out validation: 8 x 3h windows (never used for tuning), 2x-fee stress,
// fail-key spread. Compares candidate vs v9 on identical slices.
import { loadDataset, makeHello, phaseSeed, simulate, type Dataset } from './sim.ts';
const KIT = '/home/hatch/workspace/makefun/kit-sprint-v2/kit/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e-kit';
const ds = loadDataset(KIT);
const hello = makeHello(phaseSeed('pilot-pumpfun-replay', 'dev', ds.sha256));

function makeSlices(n: number): Dataset[] {
  const times = ds.batches.map((b) => { const e = b.events.find((x: any) => x.block_time); return e ? e.block_time : 0; });
  let t0 = Infinity, t1 = -Infinity;
  for (const t of times) if (t > 0) { if (t < t0) t0 = t; if (t > t1) t1 = t; }
  const span = (t1 - t0) / n;
  const out: Dataset[] = [];
  for (let w = 0; w < n; w++) {
    const lo = t0 + w * span, hi = w === n - 1 ? t1 + 1 : t0 + (w + 1) * span;
    const created = new Set<string>();
    for (const e of ds.events) if (e.event === 'CreateEvent' && e.block_time >= lo && e.block_time < hi) created.add(e.mint);
    const batches: any[] = []; const events: any[] = [];
    ds.batches.forEach((b, i) => {
      const t = times[i]!;
      if (t < lo || t >= hi) return;
      const evs = b.events.filter((e: any) => created.has(e.mint));
      if (!evs.length) return;
      batches.push({ slot: b.slot, events: evs }); events.push(...evs);
    });
    out.push({ sha256: ds.sha256, events, endSlot: batches.length ? batches[batches.length - 1].slot : 0, batches });
  }
  return out;
}

async function run(modPath: string, label: string) {
  const mod = await import(modPath);
  const make = () => mod.createStrategy({ ...mod.DEFAULT_PARAMS });
  const slices = makeSlices(8);
  const nets: number[] = [];
  for (const s of slices) {
    const r = simulate(s, hello, make(), { failKey: 11n });
    nets.push(Number(r.netPnl) / 1e9);
  }
  const pooled = nets.reduce((a, b) => a + b, 0);
  const pos = nets.filter((x) => x > 0).length;
  // 2x fees on FULL24
  const r2 = simulate(ds, hello, make(), { failKey: 11n, feeMultiplier: 2n });
  const r1 = simulate(ds, hello, make(), { failKey: 11n });
  const keys = [11n, 22n, 33n, 44n, 55n].map((failKey) => Number(simulate(ds, hello, make(), { failKey }).netPnl) / 1e9);
  console.log(`${label}: 3h slices [${nets.map((x) => x.toFixed(3)).join(', ')}] pooled ${pooled.toFixed(3)} pos ${pos}/8`);
  console.log(`${label}: FULL24 net ${(Number(r1.netPnl) / 1e9).toFixed(3)} dd ${r1.maxDrawdown.toFixed(3)} fills ${r1.fills} mints ${r1.mints} | 2xFees ${(Number(r2.netPnl) / 1e9).toFixed(3)} | failKeys [${keys.map((x) => x.toFixed(3)).join(', ')}]`);
  return { nets, pooled };
}
const a = await run('./v9.ts', 'v9 ');
const b = await run('../strategy-final.ts', 'v12');
console.log(`held-out pooled: v12 ${b.pooled.toFixed(3)} vs v9 ${a.pooled.toFixed(3)}`);
