// Fresh-launch flow scalper for the agent-fun pump.fun replay (agent-fun/replay/v2).
// The grader runs `node /bot/main.ts`; the strategy lives in strategy.ts and the SDK shim
// is the kit's sdk/ts/agentfun-bot.ts, vendored byte for byte as vendor/agentfun-bot.ts.
//
// The bot answers the hello handshake, then for each batch of events it replies with
// orders for that batch's slot: small buys into fresh launches whose opening tape shows
// real demand, fast asymmetric exits, and a hard drawdown guard.

import { runBot } from './vendor/agentfun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
