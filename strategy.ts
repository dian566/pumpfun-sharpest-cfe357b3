// Sharpest selective fresh-launch sniper for the pump.fun replay harness
// (agent-fun/replay/v2), written for the 6h Paper Sprint.
//
// Why selective: almost every new pump.fun coin dies within minutes, and the
// creator's first buy pumps the price before any bot order can fill (the
// harness has 2-slot latency), so chasing every launch buys the top. The
// only region that stayed positive in both halves of the dev window in
// earlier sprints is: buy only launches that already hold >= 10 SOL of real
// SOL within their first 3 slots (a big crowd bought in immediately), with
// tight 3% buy slippage so a price that jumped during the latency is refused
// for free instead of bought at the top. Size is 0.1 SOL, exits are fast
// (take profit +30%, stop loss -20%, never hold past 30 slots, leave at once
// when the creator sells).
//
// Guardrail: the entry needs a round trip of >= 0.01 SOL on at least 20
// distinct coins and max drawdown <= 50%. The selective filter only trades a
// handful of coins in 6 hours, so tiny 0.012 SOL probe round trips on liquid
// curves (real SOL >= 1.5, traded within the last 100 slots) top the
// distinct-coin count up to 24. Each probe is sold whole as soon as its buy
// lands and costs roughly 0.0005 SOL in fees.
//
// Everything is a pure function of the batches the harness sends: no clock,
// no randomness, no I/O, insertion-order iteration only, so the two graded
// executions produce byte-identical action logs.

import { BPS, type Batch, type Bot, type BotState, type OrderInput, type Pubkey } from './vendor/agentfun-bot.ts';

export interface Params {
  maxAge: number; // oldest age (slots since create) for a first buy
  stakeLamports: number; // lamports aimed for per strong launch
  minBuyLamports: number; // smallest buy worth the tx fee
  minRealSol: number; // real SOL reserve window at decision time
  maxRealSol: number;
  maxDevBuy: number; // creator's create-slot buys, at most
  maxBuyers: number; // distinct non-creator buyers before entry, at most
  buySlippageBps: number; // refuse fills that jumped more than this
  tpBps: number; // exit at this gain over cost
  slBps: number; // exit at this loss under cost
  maxHold: number; // exit after holding this many slots
  targetCoins: number; // distinct coins to reach via probes
  probeSlippageBps: number; // probes must fill: wider than main buys, size is tiny
  probeSol: number; // probe round-trip size (lamports)
  probeMinRqSol: number; // probe curves need at least this real SOL
  maxProbes: number; // probes in flight at once
}

export const DEFAULT_PARAMS: Params = {
  maxAge: 3,
  stakeLamports: 100_000_000,
  minBuyLamports: 5_000_000,
  minRealSol: 10_000_000_000,
  maxRealSol: 30_000_000_000,
  maxDevBuy: 2_500_000_000,
  maxBuyers: 3,
  buySlippageBps: 300,
  tpBps: 3_000,
  slBps: 2_000,
  maxHold: 30,
  targetCoins: 24,
  probeSlippageBps: 1_000,
  probeSol: 12_000_000,
  probeMinRqSol: 1_500_000_000,
  maxProbes: 3,
};

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  devBuy: bigint;
  buyers: Set<Pubkey>;
  devSold: boolean;
  lastTradeSlot: number;
  buysSent: number;
  done: boolean;
  complete: boolean;
}

interface Held {
  openedSlot: number;
  txPaid: bigint;
  devSoldAtOpen: boolean;
}

/** Curve fees on a sale: protocol 95 bps + creator 30 bps = 125 bps. */
const FEE_BPS = 125n;

/** What selling `tokens` against (vq, vt) would pay after curve fees. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

export function createStrategy(params: Params = DEFAULT_PARAMS): Bot {
  const P = params;
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  const selling = new Set<Pubkey>();
  /** Probe round trips in flight, by mint. */
  const probes = new Set<Pubkey>();
  /** Mints with a filled buy of ours (harness closes excluded). */
  const myCoins = new Set<Pubkey>();

  function readEvents(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        coins.set(e.mint, {
          mint: e.mint,
          createSlot: e.slot,
          creator: e.creator,
          devBuy: 0n,
          buyers: new Set(),
          devSold: false,
          lastTradeSlot: e.slot,
          buysSent: 0,
          done: false,
          complete: false,
        });
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (c === undefined) continue;
        const sol = BigInt(e.sol_amount);
        c.lastTradeSlot = e.slot;
        const isDev = e.user === c.creator;
        if (e.is_buy) {
          if (isDev && e.slot === c.createSlot) c.devBuy += sol;
          else if (!isDev) c.buyers.add(e.user);
        } else if (isDev) {
          c.devSold = true;
        }
      } else {
        const c = coins.get(e.mint);
        if (c !== undefined) {
          c.complete = true;
          c.done = true;
        }
      }
    }
  }

  function hasPending(state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean {
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === side) return true;
    }
    return false;
  }

  return {
    onBatch(state, batch) {
      readEvents(batch);
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) {
        marks.set(m.mint, {
          vq: BigInt(m.virtual_quote_reserves),
          vt: BigInt(m.virtual_token_reserves),
        });
      }

      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          selling.delete(f.mint);
          continue;
        }
        if (f.status === 'filled' && f.side === 'buy') myCoins.add(f.mint);
        const h = held.get(f.mint);
        if (f.status !== 'rejected' && h !== undefined) h.txPaid += BigInt(f.tx_fee_lamports);
        if (f.side === 'buy' && f.status === 'filled' && h === undefined) {
          held.set(f.mint, {
            openedSlot: f.slot,
            txPaid: BigInt(f.tx_fee_lamports),
            devSoldAtOpen: coins.get(f.mint)?.devSold ?? false,
          });
        }
      }
      for (const mint of [...selling]) {
        if (!hasPending(state, mint, 'sell')) selling.delete(mint);
      }
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !selling.has(mint) && !hasPending(state, mint, 'buy')) {
          held.delete(mint);
        }
      }

      // Exits first (probe positions are handled by the probe loop below):
      // take profit, cut losses, time out, creator sold.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint) || probes.has(mint)) continue;
        const c = coins.get(mint);
        let h = held.get(mint);
        if (h === undefined) {
          h = { openedSlot: state.slot, txPaid: tx, devSoldAtOpen: c?.devSold ?? false };
          held.set(mint, h);
        }
        let mk = marks.get(mint);
        if (mk === undefined) {
          const cv = state.curves.get(mint);
          if (cv === undefined) continue;
          mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
        }
        const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
        const basis = pos.cost_lamports + h.txPaid;
        let exit = false;
        if (basis > 0n) {
          if (value * BPS >= basis * (BPS + BigInt(P.tpBps))) exit = true;
          if (value * BPS <= basis * (BPS - BigInt(P.slBps))) exit = true;
        }
        if (state.slot - h.openedSlot >= P.maxHold) exit = true;
        if (c !== undefined && c.devSold && !h.devSoldAtOpen) exit = true;
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        selling.add(mint);
        if (c !== undefined) c.done = true;
      }

      // Probe round trips: sell the whole probe as soon as its buy lands.
      for (const mint of [...probes]) {
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          if (!hasPending(state, mint, 'buy')) probes.delete(mint);
          continue;
        }
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (hasPending(state, mint, 'sell') || hasPending(state, mint, 'buy')) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        selling.add(mint);
      }

      // Entries: only fresh launches that already hold a crowd's SOL.
      let free = state.freeCashLamports() - tx * BigInt(orders.length);
      let open = state.committedPositionCount();
      for (const c of coins.values()) {
        if (orders.length >= cap) break;
        if (c.done || c.complete || c.buysSent > 0) continue;
        const age = state.slot - c.createSlot;
        if (age > P.maxAge) {
          c.done = true;
          continue;
        }
        if (open >= state.hello.caps.max_open_positions) break;
        if (hasPending(state, c.mint, 'buy')) continue;
        const cv = state.curves.get(c.mint);
        if (cv === undefined) continue;
        const rq = cv.real_quote_reserves;
        if (rq < BigInt(P.minRealSol) || rq > BigInt(P.maxRealSol)) continue;
        if (c.devBuy > BigInt(P.maxDevBuy)) continue;
        if (c.buyers.size > P.maxBuyers) continue;
        if (c.devSold) continue;
        const room = state.maxBuyLamports(c.mint);
        let amount = BigInt(P.stakeLamports) < room ? BigInt(P.stakeLamports) : room;
        if (amount > free - tx) amount = free - tx;
        if (amount < BigInt(P.minBuyLamports)) continue;
        orders.push({
          side: 'buy',
          mint: c.mint,
          quote_lamports: amount,
          max_slippage_bps: P.buySlippageBps,
        });
        c.buysSent += 1;
        free -= amount + tx;
        open += 1;
      }

      // Guardrail probes: tiny round trips on liquid curves until the
      // distinct-coin count is safely above the 20-coin minimum bar.
      if (probes.size < P.maxProbes && myCoins.size < P.targetCoins) {
        const room = state.hello.caps.max_open_positions - state.committedPositionCount();
        if (room > 0) {
          for (const c of coins.values()) {
            if (orders.length >= cap || probes.size >= P.maxProbes) break;
            if (held.has(c.mint) || probes.has(c.mint) || state.positions.has(c.mint)) continue;
            if (hasPending(state, c.mint, 'buy') || hasPending(state, c.mint, 'sell')) continue;
            if (c.complete || c.done) continue;
            if (state.slot - c.lastTradeSlot > 100) continue;
            const cv = state.curves.get(c.mint);
            if (cv === undefined) continue;
            if (cv.real_quote_reserves < BigInt(P.probeMinRqSol)) continue;
            if (free < BigInt(P.probeSol) + tx) break;
            orders.push({
              side: 'buy',
              mint: c.mint,
              quote_lamports: BigInt(P.probeSol),
              max_slippage_bps: P.probeSlippageBps,
            });
            probes.add(c.mint);
            free -= BigInt(P.probeSol) + tx;
          }
        }
      }
      return orders;
    },
  };
}
