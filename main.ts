// Selective momentum paper bot for hourly Solana bars (agent-fun/bars-replay/v1).
//
// Idea: a 72-hour final window is too short to be fully invested all the time.
// The bot only holds real size in assets whose 18-bar log momentum clears a
// hurdle and whose 4-bar momentum has not rolled over. When nothing clears
// the hurdle it keeps a small rotating probe in the relative-strength leader
// instead of sitting completely idle, so it stays engaged (and keeps trading)
// without taking full directional risk in a falling tape. Positions are cut
// on a trailing stop from their peak close, or when short momentum breaks.
//
// Everything is deterministic: decisions depend only on the bars received.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 18; // bars for the main momentum read
const FAST = 4; // bars for the rollover read
const HURDLE = 0.022; // main-window log return an asset must clear for core size
const TOP_K = 3; // most core positions at once
const REBALANCE_EVERY = 6; // bars between core rebalances
const TRAILING_STOP = 0.03; // cut a core position 3% below its peak close
const PROBE_STOP = 0.025; // tighter cut for the small probe
const FAST_EXIT = -0.015; // 4-bar log return that says momentum has broken
const PROBE_FRACTION = 0.05; // probe size as a share of equity
const PROBE_ROTATE = 12; // bars before the probe is refreshed
const MAX_SLIPPAGE_BPS = 250;

interface Track {
  closes: number[];
  peak: number;
}

const tracks = new Map<string, Track>();
let probeSymbol: string | null = null;
let probeSince = -1000;
let barsSeen = 0;

function trackFor(symbol: string): Track {
  let track = tracks.get(symbol);
  if (track === undefined) {
    track = { closes: [], peak: 0 };
    tracks.set(symbol, track);
  }
  return track;
}

// Log return over the last `span` bars (or as much history as exists).
function logReturn(closes: number[], span: number): number {
  const back = Math.min(span, closes.length - 1);
  if (back <= 0) return 0;
  return Math.log(closes[closes.length - 1] / closes[closes.length - 1 - back]);
}

function sellAll(state: BarsState, symbol: string, orders: OrderInput[]): void {
  const held = state.positions.get(symbol);
  if (held !== undefined && held.qty > 0n) {
    orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
  }
}

function onBatch(state: BarsState): OrderInput[] {
  barsSeen += 1;
  const orders: OrderInput[] = [];

  // Record this bar's closes and refresh peak marks for held positions.
  for (const symbol of state.symbols.keys()) {
    const close = state.close(symbol);
    if (close === null) continue;
    const price = Number(close);
    const track = trackFor(symbol);
    track.closes.push(price);
    if (track.closes.length > 64) track.closes.shift();
    if (state.positions.has(symbol) && price > track.peak) track.peak = price;
  }

  if (state.warmingUp || barsSeen < 3) return orders;

  // Risk exits first, checked every bar.
  for (const symbol of state.positions.keys()) {
    const close = state.close(symbol);
    if (close === null) continue;
    const price = Number(close);
    const track = trackFor(symbol);
    const stop = symbol === probeSymbol ? PROBE_STOP : TRAILING_STOP;
    const stoppedOut = track.peak > 0 && price < track.peak * (1 - stop);
    const rolledOver = barsSeen > 5 && logReturn(track.closes, FAST) < FAST_EXIT;
    if (stoppedOut || rolledOver) {
      sellAll(state, symbol, orders);
      if (symbol === probeSymbol) probeSymbol = null;
      track.peak = 0;
    }
  }
  if (orders.length > 0) return orders;

  // Rank the universe by blended momentum.
  const ranked = [...state.symbols.keys()]
    .filter((symbol) => trackFor(symbol).closes.length >= 3)
    .map((symbol) => {
      const closes = trackFor(symbol).closes;
      const main = logReturn(closes, LOOKBACK);
      const fast = logReturn(closes, FAST);
      return { symbol, main, fast, score: main + 0.7 * fast };
    })
    .sort((a, b) => b.score - a.score);
  if (ranked.length === 0) return orders;

  const core = ranked
    .slice(0, TOP_K)
    .filter((entry) => entry.main > HURDLE && entry.fast > 0);
  const equity = Number(state.equity);

  // No core candidate: keep only the small probe in the leader.
  if (core.length === 0) {
    const leader = ranked[0].symbol;
    const probeHeld = probeSymbol !== null && state.positions.has(probeSymbol);
    if (!probeHeld || barsSeen - probeSince >= PROBE_ROTATE) {
      if (probeSymbol !== null && probeSymbol !== leader) {
        sellAll(state, probeSymbol, orders);
        probeSymbol = null;
        return orders;
      }
      // Exit any leftover non-probe positions before probing.
      for (const symbol of state.positions.keys()) {
        if (symbol !== leader) sellAll(state, symbol, orders);
      }
      if (orders.length > 0) return orders;
      if (!state.positions.has(leader)) {
        const spend = Math.min(PROBE_FRACTION * equity, Number(state.cash) * 0.99);
        if (spend > 0) {
          orders.push({
            side: 'buy',
            symbol: leader,
            notional_quote_units: BigInt(Math.floor(spend)),
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
          probeSymbol = leader;
          probeSince = barsSeen;
          trackFor(leader).peak = Number(state.close(leader) ?? 0n);
        }
      } else {
        probeSymbol = leader;
        probeSince = barsSeen;
      }
    }
    return orders;
  }

  // Core regime: rebalance on schedule (or immediately if flat).
  const flat = state.positions.size === 0;
  if (!flat && (barsSeen - 3) % REBALANCE_EVERY !== 0) return orders;

  const targetShare = Math.min(0.95 / core.length, 0.24);
  const targets = new Map(core.map((entry) => [entry.symbol, targetShare * equity]));

  for (const symbol of state.positions.keys()) {
    const target = targets.get(symbol);
    const held = state.positions.get(symbol);
    const value = held === undefined ? 0 : Number(state.value(symbol, held.qty));
    if (target === undefined || value > target * 1.6) {
      sellAll(state, symbol, orders);
      if (symbol === probeSymbol) probeSymbol = null;
      trackFor(symbol).peak = 0;
    }
  }

  // Buys are funded only from cash on hand; sell proceeds land next bar.
  let spendable = Number(state.cash);
  for (const [symbol, target] of targets) {
    const held = state.positions.get(symbol);
    const value = held === undefined ? 0 : Number(state.value(symbol, held.qty));
    const need = target - value;
    if (need > 0.03 * equity && spendable > 0) {
      const room = Number(state.weightRoom(symbol));
      const spend = Math.min(need, spendable * 0.99, room);
      if (spend > 0) {
        orders.push({
          side: 'buy',
          symbol,
          notional_quote_units: BigInt(Math.floor(spend)),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        spendable -= spend;
        if (trackFor(symbol).peak === 0) {
          trackFor(symbol).peak = Number(state.close(symbol) ?? 0n);
        }
      }
    }
  }
  return orders;
}

await runBars({ onBatch });
