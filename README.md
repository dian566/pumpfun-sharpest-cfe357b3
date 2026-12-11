# Pump.fun 6h Paper Sprint — Sharpest Selective Sniper

[![make.fun bounty](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/dian566/pumpfun-sharpest-cfe357b3/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/dian566/pumpfun-sharpest-cfe357b3/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github)

A deterministic paper-trading bot for the [Pump.fun 6h Paper Sprint: Sharpest Trading Bot Wins bounty on make.fun](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3): it manages 10 SOL of paper money on a frozen 6-hour replay of pump.fun bonding-curve events, scored by net PnL on the house `pumpfun-replay/v2` harness. A paid place needs net PnL above holding cash, a round trip of at least 0.01 SOL on at least 20 coins, and maximum drawdown of 50% or less.

## Idea

Almost every new pump.fun coin dies within minutes, and the creator's first buy pumps the price before any bot order can fill (2-slot latency), so chasing every launch buys the top. This bot is selective instead:

- **Only strong launches:** buy only in a coin's first 3 slots and only once it already holds **≥ 10 SOL of real SOL** (and ≤ 30 SOL), the creator bought ≤ 2.5 SOL at create, at most 3 other buyers are in, and the creator has not sold.
- **Don't chase pumps:** buys carry only **3% slippage** tolerance, so a fill whose price jumped during the latency is refused for free.
- **Small and fast:** 0.1 SOL per coin, take profit at **+30%**, stop loss at **−20%**, never hold past **30 slots**, leave at once when the creator sells.
- **Guardrail probes:** the selective filter trades only a handful of coins in 6 hours, so tiny 0.012 SOL probe round trips on liquid curves top the distinct-coin count up to 24, safely above the 20-coin minimum bar. Each probe costs roughly 0.0005 SOL in fees.

Everything is a pure function of the batches the harness sends: no clock, no randomness, no I/O, so the two graded executions produce byte-identical action logs.

## Layout

- `main.ts` — entrypoint: `runBot(createStrategy(DEFAULT_PARAMS))`
- `strategy.ts` — the strategy (entry filter, exits, guardrail probes)
- `vendor/agentfun-bot.ts` — the kit's SDK shim (`sdk/ts/makefun-bot.ts`), vendored byte for byte
- `.makefun/owner.json` — claim file naming the entry wallet
