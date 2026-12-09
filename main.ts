// Entrypoint for the Pump.fun 6H Paper Sprint entry (bounty
// u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e). The grader
// runs this file with `node /bot/main.ts`; all trading logic lives in
// strategy.ts and the replay plumbing in vendor/makefun-bot.ts.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

const sprintStrategy = createStrategy(DEFAULT_PARAMS);

await runBot(sprintStrategy);
