// Entrypoint for the Solana sprint bot.
//
// The grader runs this file directly (`node main.ts`); Node strips the
// types, so there is no build step and no dependency to install. All of
// the trading logic lives in ./strategy.ts; this file only wires the
// strategy into the harness shim in ./vendor/makefun-bot.ts and starts it.
//
// The bot is deterministic: it never reads the clock, the environment, or
// Math.random, so the two grading runs produce identical action logs.

import { runBot } from './vendor/makefun-bot.ts';
import { createSolanaSprintBot } from './strategy.ts';

// runBot rejects on a protocol or order error; report it on stderr and
// fail with a plain exit code instead of an unhandled rejection.
try {
  await runBot(createSolanaSprintBot());
} catch (error) {
  console.error(`[sprint] failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
