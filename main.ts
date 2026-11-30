// Solana Sprint — 6-Hour Memecoin Paper-Trading Bot.
// A two-sleeve paper bot for net-PnL ranking on a 6-hour replay window: a rider buys curves
// once their real SOL reserve reaches [40, 60] SOL and holds them toward completion (+100% TP,
// -12% SL, 0.24 SOL stake), while a probe sleeve keeps the counted-mint pace at one round
// trip per 15 minutes of block time so the 20-mint guardrail is met on any window length.
// See strategy.ts for the full design and the dev-window evidence behind it.
//
// How the replay drives this file: the engine sends a hello first, then one batch per slot;
// we answer each batch with orders. Nothing here reads the clock, the network, or any file
// outside this repository, so the two grading executions agree byte for byte.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS, type Params } from './strategy.ts';

// Sprint config: the validated defaults, pinned explicitly instead of inherited blindly.
// Backtest (offline sim, byte-identical dataset to this kit, fail keys 11/22/33/44):
//   exposure 0.25 SOL -> FULL PnL +0.167 SOL, Sharpe +0.039, 95 mints, max DD 9.6%,
//     both 12h halves positive (+0.133 / +0.101 SOL), guardrail PASS on every fail key.
//   exposure 0.48 SOL (two concurrent 0.24 riders, the "one more notch" candidate) ->
//     FULL PnL -0.018 SOL, second half -0.085 SOL: overlapping riders dump together, so the
//     extra rider adds correlated loss, not diversification. REJECTED by the evidence.
// Per-position risk is unchanged either way (0.24 SOL stake, +100% TP, -12% SL); the cap is
// what keeps the book to one rider at a time.
const SPRINT_PARAMS: Params = { ...DEFAULT_PARAMS, maxExposureSol: 0.25 };

await runBot(createStrategy(SPRINT_PARAMS));
