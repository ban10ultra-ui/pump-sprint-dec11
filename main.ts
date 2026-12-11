// Entrypoint for the pump.fun 6h paper sprint. The grader runs `node /bot/main.ts`;
// the strategy lives in strategy.ts and the wire shim is the kit SDK, vendored.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
