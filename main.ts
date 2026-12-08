// Pump.fun 6H paper bot: curve-progress breakout with volume confirmation.
//
// Entry point the grader runs as `node /bot/main.ts` (Node 22 strips the
// types, zero dependencies). The wire is owned by the vendored shim: it reads
// one JSON line at a time from stdin — a hello, then one batch per slot, then
// a done — and writes exactly one reply per batch on stdout. This file only
// wires the strategy into that loop and logs a little to stderr, because
// stdout carries replies and nothing else may touch it.
//
// The strategy itself lives in strategy.ts: it tracks each mint's bonding
// curve progress from its reserves, enters early while buy pressure is rising
// and the price has lifted off its own baseline, and exits on a staged
// ladder (+25% half, +60% rest), a -15% stop, or a time exit after 1800
// slots without progress. Every decision comes from the hello message, each
// batch, and the orders already sent — the slot numbers and reserves the
// harness delivers — never from the clock or any randomness, so the two
// executions the grader runs produce byte-identical action logs.

import { LAMPORTS_PER_SOL, runBot } from './vendor/makefun-bot.ts';
import { CurveBreakoutStrategy } from './strategy.ts';

const strategy = new CurveBreakoutStrategy();
let batchesAnswered = 0;

await runBot({
  onHello(state) {
    console.error(
      `[bot] hello: seed=${state.hello.seed} capital=${state.hello.capital.lamports} lamports ` +
        `(${Number(BigInt(state.hello.capital.lamports)) / Number(LAMPORTS_PER_SOL)} SOL), ` +
        `max ${state.hello.caps.max_open_positions} open positions, ` +
        `latency ${state.hello.latency_slots} slots`,
    );
  },

  onBatch(state, batch) {
    batchesAnswered++;
    const orders = strategy.decide(state, batch);
    if (orders.length > 0) {
      console.error(
        `[bot] batch ${batch.seq} slot ${batch.slot}: ${orders.length} orders ` +
          `(${orders.filter((o) => o.side === 'buy').length} buys, ` +
          `${orders.filter((o) => o.side === 'sell').length} sells), ` +
          `${state.positions.size} open positions, ` +
          `${state.curves.size} curves seen, ` +
          `cash ${state.cash} lamports`,
      );
    }
    return orders;
  },

  onDone(state, done) {
    console.error(
      `[bot] done (${done.reason}) after ${batchesAnswered} batches: final cash ${state.cash} lamports, ` +
        `${state.positions.size} positions left open`,
    );
  },
}).catch((error: unknown) => {
  // A protocol violation or a broken reply must end the run loudly on
  // stderr, never silently, so a bad bot fails on this machine and not
  // somewhere inside grading.
  console.error(`[bot] fatal: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
