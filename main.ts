// Pump paper bot: deterministic strength-at-scale rotation for
// agent-fun/replay/v2.
//
// Protocol shape: the harness sends hello, then one batch per slot; this bot
// answers each batch with orders. It never uses the network or randomness:
// every decision is a pure function of the events seen so far.
//
// Idea, in plain terms: pump.fun curves mostly die, so capital preservation
// beats prediction. Only join a coin after several independent buyers have
// already pushed its price up over a short slot window (sustained buy
// pressure, not one whale print), keep each stake small relative to the
// 10 SOL bankroll and to the curve's real reserve, then leave quickly on
// take-profit, a trailing fade, a hard stop, or a time stop. Each mint is
// traded at most once, which naturally rotates through many distinct coins
// and satisfies the round-trip guardrail without revenge re-entries.
// If distinct round trips are lagging late in the window, entry thresholds
// relax in tiers and stakes shrink, so the guardrail is met with small,
// cheap filler trades rather than big late bets.

import { runBot, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// ---- entry parameters -------------------------------------------------------
// Dev-window analysis: generic momentum churn loses to fees (median trade
// deeply negative, payoff concentrated in rare runners). The one robust
// pattern was strength at scale: curves whose real reserve pushes through
// roughly 30 SOL keep travelling toward completion often enough, with
// enough upside, to pay for the losers -- provided winners are not capped
// early. So primary entries wait for that reserve level; small filler
// trades only top up the distinct-coin guardrail late in the window.
const MIN_REAL_SOL = 28.0;
const MAX_REAL_SOL = 62.0; // near completion (~85 SOL) upside is mostly gone
const TARGET_STAKE_SOL = 0.45;
const FILLER_STAKE_SOL = 0.025;
const MIN_STAKE_SOL = 0.02; // comfortably above the 0.01 SOL round-trip floor
const WINDOW_SLOTS = 220;
const BUY_SLIPPAGE_BPS = 250; // tight: a rejected chase retries next batch
const SELL_SLIPPAGE_BPS = 2500; // exits must fill; a rejected sell traps capital

// ---- exit parameters --------------------------------------------------------
// Asymmetric payoff: cap nothing early, trail only after a large gain,
// stop wide enough that ordinary noise does not shake the position out.
const TAKE_PROFIT = 0.9;
const TRAIL_ARM = 0.5;
const TRAIL_GIVEBACK = 0.3;
const STOP_LOSS = -0.18;
const SOFT_TIME_SLOTS = 700;
const SOFT_TIME_MIN_GAIN = 0.02;
const HARD_TIME_SLOTS = 1600;

interface Print {
  slot: number;
  price: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface CoinTrack {
  prints: Print[];
  firstPrice: number;
  peakPrice: number;
  lastSlot: number;
}

interface OpenTrade {
  entrySlot: number;
  peakValueRatio: number;
  filler: boolean;
}

const tracks = new Map<string, CoinTrack>();
const openTrades = new Map<string, OpenTrade>();
const attempted = new Set<string>(); // mints we already bought (or tried to)
const completed = new Set<string>(); // mints with a filled sell/close
let firstSlot = -1;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

/** Estimated net SOL from selling `tokens` into the curve right now. */
function sellValueSol(state: BotState, mint: string, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (!curve || tokens <= 0n) return 0;
  const vq = Number(curve.virtual_quote_reserves);
  const vt = Number(curve.virtual_token_reserves);
  const t = Number(tokens);
  if (vq <= 0 || vt <= 0) return 0;
  // Constant-product proceeds before fees, then ~125bps curve fees and tx fee.
  const gross = (vq * t) / (vt + t);
  return (gross * 0.9875) / SOL - Number(state.txFeeLamports()) / SOL;
}

function pendingSide(state: BotState, mint: string, side: 'buy' | 'sell'): boolean {
  for (const p of state.pending.values()) {
    if (p.order.mint === mint && p.order.side === side) return true;
  }
  return false;
}

interface Signal {
  mint: string;
  score: number;
  stakeSol: number;
  filler: boolean;
}

function evaluate(
  state: BotState,
  mint: string,
  now: number,
  tier: number,
): Signal | null {
  const curve = state.curves.get(mint);
  const track = tracks.get(mint);
  if (!curve || !track || curve.complete) return null;
  if (attempted.has(mint) || state.positions.has(mint)) return null;
  if (pendingSide(state, mint, 'buy')) return null;

  const realSol = Number(curve.real_quote_reserves) / SOL;
  if (realSol > MAX_REAL_SOL) return null;
  // Primary strength entries are never downgraded by the filler tier.
  const primary = realSol >= MIN_REAL_SOL;
  if (!primary && (tier === 0 || realSol < 1.2)) return null;

  const capSol = Number(state.maxBuyLamports(mint)) / SOL;
  const wanted = primary ? TARGET_STAKE_SOL : FILLER_STAKE_SOL;
  const stakeSol = Math.min(wanted, capSol * 0.95);
  if (stakeSol < MIN_STAKE_SOL) return null;

  const recent = track.prints.filter((p) => p.slot >= now - WINDOW_SLOTS);
  const minPrints = primary ? 3 : tier === 1 ? 5 : tier === 2 ? 4 : 3;
  if (recent.length < minPrints) return null;

  const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  if (price <= 0) return null;
  const ref = recent[0].price;
  if (ref <= 0) return null;
  const ret = price / ref - 1;

  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  const buyers = new Set<string>();
  let recentPeak = 0;
  for (const p of recent) {
    if (p.price > recentPeak) recentPeak = p.price;
    if (p.buy) {
      buySol += p.sol;
      buys += 1;
      buyers.add(p.user);
    } else {
      sellSol += p.sol;
    }
  }
  const flow = buySol + sellSol;
  if (flow <= 0) return null;
  const buyShare = buySol / flow;
  const fadeFromPeak = recentPeak > 0 ? price / recentPeak - 1 : 0;
  const lastThree = recent.slice(-3);
  const lastBuys = lastThree.filter((p) => p.buy).length;

  // Tier thresholds: strict momentum first, cheaper filler only when the
  // distinct-coin guardrail needs help late in the window.
  const minRet = primary ? -0.02 : [0, 0.05, 0.02, -0.01][tier];
  const maxRet = primary ? 2.5 : 0.95;
  const minBuyShare = primary ? 0.5 : [0, 0.58, 0.55, 0.52][tier];
  const minBuyers = primary ? 2 : 3;
  if (ret < minRet || ret > maxRet) return null;
  if (buyShare < minBuyShare) return null;
  if (buyers.size < minBuyers) return null;
  if (!primary && buys < Math.ceil(recent.length * 0.55)) return null;
  if (!primary && lastBuys < 2) return null;
  if (fadeFromPeak < (primary ? -0.09 : -0.045)) return null;

  const score =
    (primary ? 10 : 0) + Math.min(ret, 0.6) * 2 + buyShare +
    Math.min(buyers.size, 10) * 0.03 + Math.min(flow, 8) * 0.02 -
    Math.abs(fadeFromPeak);
  return { mint, score, stakeSol, filler: !primary };
}

await runBot({
  onBatch(state, batch) {
    const now = batch.slot;
    if (firstSlot < 0) firstSlot = now;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // ---- learn from this batch's events ------------------------------------
    const touched = new Set<string>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!tracks.has(e.mint)) {
          tracks.set(e.mint, { prints: [], firstPrice: 0, peakPrice: 0, lastSlot: now });
        }
      } else if (e.event === 'TradeEvent') {
        touched.add(e.mint);
        let track = tracks.get(e.mint);
        if (!track) {
          track = { prints: [], firstPrice: 0, peakPrice: 0, lastSlot: now };
          tracks.set(e.mint, track);
        }
        const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (track.firstPrice === 0) track.firstPrice = price;
        if (price > track.peakPrice) track.peakPrice = price;
        track.lastSlot = now;
        track.prints.push({
          slot: e.slot,
          price,
          buy: e.is_buy,
          sol: Number(BigInt(e.quote_amount)) / SOL,
          user: e.user,
        });
        if (track.prints.length > 48) track.prints.splice(0, track.prints.length - 48);
      }
    }

    // ---- bookkeeping from fills ---------------------------------------------
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status === 'filled') {
        if (!openTrades.has(f.mint)) {
          openTrades.set(f.mint, { entrySlot: now, peakValueRatio: 1, filler: false });
        }
      } else if (f.side === 'buy' && f.status !== 'filled') {
        attempted.delete(f.mint); // rejected/failed: the mint may qualify again
      } else if (f.side === 'sell' && f.status === 'filled') {
        completed.add(f.mint);
        openTrades.delete(f.mint);
      }
    }

    // ---- exits first: freeing a slot matters more than a new entry ----------
    for (const [mint, holding] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (pendingSide(state, mint, 'sell')) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue; // harness closes completed curves
      let trade = openTrades.get(mint);
      if (!trade) {
        trade = { entrySlot: now, peakValueRatio: 1, filler: false };
        openTrades.set(mint, trade);
      }
      const costSol = Number(holding.cost_lamports) / SOL;
      if (costSol <= 0) continue;
      const valueRatio = sellValueSol(state, mint, holding.token_amount) / costSol;
      if (valueRatio > trade.peakValueRatio) trade.peakValueRatio = valueRatio;
      const gain = valueRatio - 1;
      const held = now - trade.entrySlot;
      const tp = trade.filler ? 0.1 : TAKE_PROFIT;
      const stop = trade.filler ? -0.07 : STOP_LOSS;
      const shouldExit =
        gain >= tp ||
        gain <= stop ||
        (trade.peakValueRatio - 1 >= TRAIL_ARM &&
          valueRatio <= trade.peakValueRatio * (1 - TRAIL_GIVEBACK)) ||
        (held >= SOFT_TIME_SLOTS && gain < SOFT_TIME_MIN_GAIN) ||
        held >= HARD_TIME_SLOTS;
      if (shouldExit) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
      }
    }

    // ---- entries -------------------------------------------------------------
    const elapsed = now - firstSlot;
    const distinctSoFar = new Set([...completed, ...state.positions.keys()]).size;
    const need = 22 - distinctSoFar;
    let tier = 0;
    if (need > 0 && elapsed > 80000) tier = 3;
    else if (need > 5 && elapsed > 55000) tier = 2;
    else if (need > 11 && elapsed > 30000) tier = 1;

    let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
    // Sells sent this batch do not free a slot until they fill, so entries
    // only use slots that are already free.
    let freeCash = state.freeCashLamports();
    const tx = state.txFeeLamports();

    if (slots > 0 && orders.length < maxOrders) {
      const signals: Signal[] = [];
      for (const mint of touched) {
        const sig = evaluate(state, mint, now, tier);
        if (sig) signals.push(sig);
      }
      // Deterministic order: score, then mint address as tie-break.
      signals.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const sig of signals) {
        if (slots <= 0 || orders.length >= maxOrders) break;
        const amount = BigInt(Math.floor(sig.stakeSol * SOL));
        if (amount < BigInt(Math.floor(MIN_STAKE_SOL * SOL))) continue;
        if (freeCash < amount + tx) continue;
        orders.push({
          side: 'buy',
          mint: sig.mint,
          quote_lamports: amount,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        attempted.add(sig.mint);
        openTrades.set(sig.mint, { entrySlot: now, peakValueRatio: 1, filler: sig.filler });
        freeCash -= amount + tx;
        slots -= 1;
      }
    }

    // ---- prune stale tracks so memory stays flat over a long window ---------
    if (tracks.size > 6000) {
      for (const [mint, track] of tracks) {
        if (tracks.size <= 4500) break;
        if (!state.positions.has(mint) && now - track.lastSlot > 6000) tracks.delete(mint);
      }
    }

    return orders;
  },
});
