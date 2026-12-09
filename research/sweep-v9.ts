// Sweep v9-family params: tune score = mean(W1,W2), held-out = mean(W3,W4).
import { loadDataset, makeHello, phaseSeed, simulate, type Dataset } from './sim.ts';
import { makeWindows } from './walk.ts';
const KIT = '/home/hatch/workspace/makefun/kit-sprint-v2/kit/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e-kit';
const modPath = process.argv[2] ?? './v9.ts';
const mod = await import(modPath);
const ds = loadDataset(KIT);
const wins = makeWindows(ds);
const hello = makeHello(phaseSeed('pilot-pumpfun-replay', 'dev', ds.sha256));
function ev(d: Dataset, params: any): number {
  const nets = [11n, 22n].map((failKey) => Number(simulate(d, hello, mod.createStrategy(params), { failKey }).netPnl) / 1e9);
  return nets.reduce((a, b) => a + b, 0) / nets.length;
}
function score(params: any) {
  const w = wins.map((x) => ev(x.ds, params));
  const full = ev(ds, params);
  return { w, tune: (w[0]! + w[1]!) / 2, held: (w[2]! + w[3]!) / 2, full };
}
const base = { ...mod.DEFAULT_PARAMS };
const configs: [string, any][] = [
  ['base', {}],
  ['scoreMode6', { earlyScoreMode: true, earlyScoreMin: 6 }],
  ['scoreMode8', { earlyScoreMode: true, earlyScoreMin: 8 }],
  ['scoreMode10', { earlyScoreMode: true, earlyScoreMin: 10 }],
  ['earlyNet0.5', { earlyMinNet10: 0.5 }],
  ['earlyNet0.15', { earlyMinNet10: 0.15 }],
  ['earlyHolders7', { earlyMinHolders: 7 }],
  ['earlyHolders3', { earlyMinHolders: 3 }],
  ['earlyMaxAge90', { earlyMaxAge: 90 }],
  ['earlyMaxAge25', { earlyMaxAge: 25 }],
  ['earlyMaxRq15', { earlyMaxRq: 15 }],
  ['earlyBuyers5', { earlyMinBuyers: 5 }],
  ['init0.15', { initialSol: 0.15 }],
  ['init0.06', { initialSol: 0.06 }],
  ['stake3', { maxStakeSol: 3, maxExposureSol: 9 }],
  ['stake1.2', { maxStakeSol: 1.2 }],
  ['accFlow0.1', { accFlowMin: 0.1 }],
  ['accRet0', { accMinRet: 0 }],
  ['add1At0.08', { add1At: 0.08 }],
  ['add2At0.2', { add2At: 0.2 }],
  ['trail0.09', { trail: 0.09 }],
  ['trail0.16', { trail: 0.16 }],
  ['trailArm0.06', { trailArm: 0.06 }],
  ['tp0.5/0.4', { tp1At: 0.5, tp1Frac: 0.4 }],
  ['tp0.2/0.2', { tp1At: 0.2, tp1Frac: 0.2 }],
  ['stop0.09', { stopLoss: 0.09 }],
  ['stop0.16', { stopLoss: 0.16 }],
  ['ts300', { timeStop: 300 }],
  ['ts600', { timeStop: 600 }],
  ['fade0.4', { fadeNetSol: 0.4 }],
  ['fade1.5', { fadeNetSol: 1.5 }],
  ['maxMain7', { maxMain: 7 }],
  ['maxEntries3', { maxEntries: 3 }],
  ['cooldown80', { cooldown: 80 }],
  ['slip150', { buySlipBps: 150, earlySlipBps: 250 }],
  ['slip800', { buySlipBps: 800, earlySlipBps: 1000 }],
  ['heat0', { heatMin: 0 }],
  ['heat0.2', { heatMin: 0.2 }],
  ['pbOn', { pbMinAge: 100, pbMaxAge: 3000 }],
  ['mainOn', { minAge: 60, maxAge: 3000 }],
  ['mainOnPbOn', { minAge: 60, maxAge: 3000, pbMinAge: 100, pbMaxAge: 3000 }],
];
const rows: any[] = [];
for (const [name, ov] of configs) {
  const s = score({ ...base, ...ov });
  rows.push({ name, ...s });
  console.log(`${name.padEnd(14)} tune ${s.tune.toFixed(3)} held ${s.held.toFixed(3)} full ${s.full.toFixed(3)} W=[${s.w.map((x: number) => x.toFixed(2)).join(',')}]`);
}
rows.sort((a, b) => (b.tune + b.held) - (a.tune + a.held));
console.log('--- top by tune+held ---');
for (const r of rows.slice(0, 8)) console.log(`${r.name} tune ${r.tune.toFixed(3)} held ${r.held.toFixed(3)} full ${r.full.toFixed(3)}`);
