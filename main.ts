// Pump.fun 6H Paper Sprint entry: selective early momentum with confirmation
// scaling and a two-stage profit ladder (see strategy.ts). The grader runs
// this file as `node /bot/main.ts`.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
