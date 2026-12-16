// Pump.fun 6H Paper Sprint (Dec 16) entry: a deterministic, paper-only
// momentum bot for the pumpfun-replay/v2 harness. The grader runs
// `node /bot/main.ts`; the strategy lives in strategy.ts and the wire
// protocol is handled by the kit's SDK shim, vendored byte for byte in
// vendor/makefun-bot.ts. No wallet, no key, no network, no real funds.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());
