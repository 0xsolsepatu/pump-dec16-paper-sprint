// Paper-only early-momentum bot for the pumpfun-replay/v2 harness
// (agent-fun/replay/v2).
//
// What the dev window shows: pump.fun coins decay relentlessly — most entry
// conditions have negative forward returns at every horizon, because most
// curves die, and the 2-slot fill latency kills any attempt to snipe a
// coin's first seconds (the price has already pumped by the fill). Chasing
// vertical momentum loses to fees (~1.25% per side) plus that latency.
//
// The pocket that survives is selective and patient:
//  - entry only on a liquid coin (6-70 SOL real reserve) in a clear
//    ~6-minute uptrend, bought on a shallow pullback rather than at the
//    peak, with buy-dominated flow from many distinct buyers;
//  - size at the harness cap (1% of real reserve), capped per position,
//    across at most 5 positions, with a long cooldown before re-entry;
//  - exits take the move quickly: take-profit, a trailing stop, a tight
//    stop-loss, a time stop and a stale-coin exit, evaluated before
//    entries each batch;
//  - a late-window fallback relaxes the filter if the bot is short of the
//    20-coin / 0.01-SOL round-trip guardrail;
//  - fully deterministic: no clock, no environment, no Math.random. Every
//    decision is a pure function of the batches the harness sends.
//
// Paper money only: this code never touches a wallet, a key, or the network.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// ---- tunable parameters (slots are Solana slots, ~0.4s each) ----
export const PARAMS = {
  // entry: selective momentum on a liquid coin, bought on a shallow pullback
  minAgeSlots: 200,
  maxAgeSlots: 100000,
  minRealSol: 6, // real quote reserve floor (order cap is 1% of it)
  maxRealSol: 70,
  minTrades: 40,
  momLongSlots: 900, // trend lookback (~6 minutes)
  momLongMin: 0.25, // trend must be up at least this
  momLongMax: 3.0,
  momShortSlots: 140, // pullback lookback (~1 minute)
  momShortMin: -0.12, // short move: shallow dip to flat, not a collapse
  momShortMax: 0.08,
  flowSlots: 320, // buy/sell flow window
  minBuyShare: 0.72, // share of flow volume that is buys
  minFlowSol: 1.5,
  minBuyers: 10, // distinct buyers in the flow window
  maxRunup: 20.0, // price vs first seen price cap
  maxDrawdownFromPeak: 0.18, // not already rolling over
  // sizing
  maxPositionSol: 0.35,
  sizeFractionOfCap: 0.92, // stay under the 1%-of-reserve order cap
  minOrderSol: 0.04,
  buySlippageBps: 700,
  sellSlippageBps: 900,
  // exits: take the move, cut the loser, do not overstay
  takeProfit: 0.18,
  stopLoss: -0.06,
  trailArm: 0.09, // trailing stop arms once up 9%
  trailGiveBack: 0.06, // ...and fires on a 6% fall from the peak
  timeStopSlots: 1200, // ~8 minutes maximum hold
  staleSlots: 700, // no trades for this long while held: leave
  // churn control
  cooldownSlots: 6000,
  maxEntriesPerMint: 2,
  // guardrail fallback: 20 round trips of >=0.01 SOL on distinct coins
  guardrailCoins: 22,
  fallbackAfterSlots: 34000, // ~3.8h into the 6h window
  fallbackUrgentSlots: 46000, // after this, any liquid coin qualifies
  fallbackMinRealSol: 2.5,
  fallbackOrderSol: 0.015,
};

interface Flow {
  slot: number;
  sol: number;
  buy: boolean;
  user: string;
}

interface Tick {
  slot: number;
  price: number;
}

interface Coin {
  ticks: Tick[];
  flow: Flow[];
  firstSlot: number;
  firstPrice: number;
  lastTradeSlot: number;
  trades: number;
  peakPrice: number;
  entries: number;
  cooldownUntil: number;
}

interface Open {
  entrySlot: number;
  entryPrice: number; // lamports per token unit, fees included via cost
  peakPrice: number;
  sold: boolean;
}

export function createStrategy(p = PARAMS) {
  const coins = new Map<string, Coin>();
  const open = new Map<string, Open>();
  const pendingBuy = new Set<string>();
  const roundTripped = new Set<string>();
  let startSlot = -1;

  function coin(mint: string, slot: number): Coin {
    let c = coins.get(mint);
    if (!c) {
      c = {
        ticks: [],
        flow: [],
        firstSlot: slot,
        firstPrice: 0,
        lastTradeSlot: slot,
        trades: 0,
        peakPrice: 0,
        entries: 0,
        cooldownUntil: 0,
      };
      coins.set(mint, c);
    }
    return c;
  }

  function priceAt(c: Coin, slot: number): number | null {
    let lo = 0;
    let hi = c.ticks.length - 1;
    let found: number | null = null;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (c.ticks[mid].slot <= slot) {
        found = c.ticks[mid].price;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return found;
  }

  function flowStats(c: Coin, now: number) {
    let buySol = 0;
    let sellSol = 0;
    const buyers = new Set<string>();
    for (let i = c.flow.length - 1; i >= 0; i--) {
      const f = c.flow[i];
      if (f.slot < now - p.flowSlots) break;
      if (f.buy) {
        buySol += f.sol;
        buyers.add(f.user);
      } else {
        sellSol += f.sol;
      }
    }
    return { buySol, sellSol, buyers: buyers.size };
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      if (startSlot < 0) startSlot = now;
      const orders: OrderInput[] = [];
      const touched = new Set<string>();

      // --- fold this batch's events into per-coin history ---
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          coin(e.mint, e.slot);
        } else if (e.event === 'TradeEvent') {
          const c = coin(e.mint, e.slot);
          const vq = Number(BigInt(e.virtual_quote_reserves));
          const vt = Number(BigInt(e.virtual_token_reserves));
          if (vt > 0) {
            const price = vq / vt;
            if (c.firstPrice === 0) c.firstPrice = price;
            if (price > c.peakPrice) c.peakPrice = price;
            c.ticks.push({ slot: e.slot, price });
          }
          c.flow.push({
            slot: e.slot,
            sol: Number(BigInt(e.quote_amount)) / SOL,
            buy: e.is_buy,
            user: e.user,
          });
          c.trades += 1;
          c.lastTradeSlot = e.slot;
          touched.add(e.mint);
        }
      }

      // --- fold fills: track entries, exits, round trips ---
      for (const f of batch.fills) {
        if (f.side === 'buy') {
          pendingBuy.delete(f.mint);
          if (f.status === 'filled' && BigInt(f.token_amount) > 0n) {
            const spent = Number(BigInt(f.quote_lamports));
            const got = Number(BigInt(f.token_amount));
            open.set(f.mint, {
              entrySlot: now,
              entryPrice: spent / got,
              peakPrice: spent / got,
              sold: false,
            });
            coin(f.mint, now).entries += 1;
          }
        } else if (f.status === 'filled' && open.has(f.mint)) {
          open.delete(f.mint);
          roundTripped.add(f.mint);
          coin(f.mint, now).cooldownUntil = now + p.cooldownSlots;
        }
      }
      // Harness closes (complete/flatten/writeoff) arrive as sell fills; drop
      // any tracked position the account no longer holds so stale state
      // never blocks a position slot.
      for (const [mint, o] of [...open]) {
        if (!state.positions.has(mint) && now - o.entrySlot > 30) {
          open.delete(mint);
          roundTripped.add(mint);
        }
      }

      const priceOf = (mint: string): number | null => {
        const curve = state.curves.get(mint);
        if (!curve || curve.virtual_token_reserves === 0n) return null;
        return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
      };

      // --- exits first: free slots and cash before considering entries ---
      for (const [mint, o] of open) {
        if (o.sold) continue;
        const holding = state.positions.get(mint);
        if (!holding || holding.token_amount === 0n) continue;
        const price = priceOf(mint);
        if (price === null) continue;
        if (price > o.peakPrice) o.peakPrice = price;
        const gain = price / o.entryPrice - 1;
        const c = coins.get(mint);
        const held = now - o.entrySlot;
        let exit = false;
        if (gain >= p.takeProfit) exit = true;
        else if (gain <= p.stopLoss) exit = true;
        else if (o.peakPrice / o.entryPrice - 1 >= p.trailArm && price <= o.peakPrice * (1 - p.trailGiveBack)) exit = true;
        else if (held >= p.timeStopSlots) exit = true;
        else if (c && now - c.lastTradeSlot >= p.staleSlots && held > 60) exit = true;
        if (exit) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: holding.token_amount,
            max_slippage_bps: p.sellSlippageBps,
          });
          o.sold = true;
        }
      }

      // --- entries ---
      const committed = state.committedPositionCount();
      const slotsLeft = Math.max(0, state.hello.caps.max_open_positions - committed);
      const freeCash = Number(state.freeCashLamports()) / SOL;
      const needFallback =
        now - startSlot > p.fallbackAfterSlots &&
        roundTripped.size + open.size < p.guardrailCoins;

      if (slotsLeft > 0 && freeCash > 0.2) {
        interface Candidate {
          mint: string;
          score: number;
          sizeSol: number;
        }
        const candidates: Candidate[] = [];
        for (const mint of touched) {
          if (open.has(mint) || pendingBuy.has(mint) || state.positions.has(mint)) continue;
          const curve = state.curves.get(mint);
          const c = coins.get(mint);
          if (!curve || !c || curve.complete) continue;
          if (c.entries >= p.maxEntriesPerMint) continue;
          const realSol = Number(curve.real_quote_reserves) / SOL;
          const price = priceOf(mint);
          if (price === null) continue;
          const capSol = Number(state.maxBuyLamports(mint)) / SOL;

          if (needFallback && !roundTripped.has(mint)) {
            // small qualifying round trip, still only on a coin with a
            // rising trend and buy-dominated flow
            if (realSol < p.fallbackMinRealSol) continue;
            const urgent = now - startSlot > p.fallbackUrgentSlots;
            const base = priceAt(c, now - p.momLongSlots);
            if (!urgent && (base === null || price / base - 1 < 0.05)) continue;
            const flow = flowStats(c, now);
            const total = flow.buySol + flow.sellSol;
            if (!urgent && (total < 0.8 || flow.buySol / total < 0.58)) continue;
            const size = Math.min(p.fallbackOrderSol, capSol * p.sizeFractionOfCap);
            if (size < 0.012) continue;
            candidates.push({ mint, score: base === null ? 0 : price / base - 1, sizeSol: size });
            continue;
          }

          const created = curve.created_slot ?? c.firstSlot;
          if (now - created < p.minAgeSlots || now - created > p.maxAgeSlots) continue;
          if (now < c.cooldownUntil) continue;
          if (realSol < p.minRealSol || realSol > p.maxRealSol) continue;
          if (c.trades < p.minTrades) continue;
          if (c.firstPrice > 0 && price / c.firstPrice - 1 > p.maxRunup) continue;
          if (c.peakPrice > 0 && price < c.peakPrice * (1 - p.maxDrawdownFromPeak)) continue;
          const longBase = priceAt(c, now - p.momLongSlots);
          const shortBase = priceAt(c, now - p.momShortSlots);
          if (longBase === null || shortBase === null) continue;
          const momLong = price / longBase - 1;
          const momShort = price / shortBase - 1;
          if (momLong < p.momLongMin || momLong > p.momLongMax) continue;
          if (momShort < p.momShortMin || momShort > p.momShortMax) continue;
          const flow = flowStats(c, now);
          const totalFlow = flow.buySol + flow.sellSol;
          if (totalFlow < p.minFlowSol) continue;
          if (flow.buySol / totalFlow < p.minBuyShare) continue;
          if (flow.buyers < p.minBuyers) continue;
          const size = Math.min(p.maxPositionSol, capSol * p.sizeFractionOfCap, freeCash * 0.25);
          if (size < p.minOrderSol) continue;
          // rank by trend strength, breadth of demand and liquidity
          const score = Math.min(momLong, 1.5) * flow.buyers * (flow.buySol / totalFlow);
          candidates.push({ mint, score, sizeSol: size });
        }
        candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
        let budget = freeCash - 0.05;
        for (const cand of candidates.slice(0, slotsLeft)) {
          if (orders.length >= state.hello.caps.max_orders_per_batch) break;
          const size = Math.min(cand.sizeSol, budget);
          if (size < 0.012) continue;
          budget -= size;
          pendingBuy.add(cand.mint);
          orders.push({
            side: 'buy',
            mint: cand.mint,
            quote_lamports: BigInt(Math.floor(size * SOL)),
            max_slippage_bps: p.buySlippageBps,
          });
        }
      }

      // keep flow windows bounded
      for (const mint of touched) {
        const c = coins.get(mint);
        if (!c) continue;
        const floor = now - p.flowSlots - 50;
        while (c.flow.length > 0 && c.flow[0].slot < floor) c.flow.shift();
        const tickFloor = now - p.momLongSlots - 500;
        while (c.ticks.length > 2 && c.ticks[1].slot < tickFloor) c.ticks.shift();
      }
      return orders.slice(0, state.hello.caps.max_orders_per_batch);
    },
  };
}
