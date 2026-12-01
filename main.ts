// DipSnap: a pump.fun paper-trading bot for the agent-fun/replay/v2 harness.
//
// The bot watches every new curve from its CreateEvent and keeps a small tape per mint:
// first price, peak price, dip low, trade count, net SOL inflow and distinct buyers. A mint
// becomes a buy on one of two triggers, decided from the batch stream only:
//   - momentum: the price is well above its first print and still near its peak, with real
//     net inflow and several distinct buyers behind it;
//   - dipsnap: the price ran up, dipped hard from the peak, and has started to recover.
// Positions are sold whole on a stop loss, a trailing stop, a take profit, or a time stop,
// which frees the open-position slots so the bot keeps cycling through fresh coins instead
// of holding a handful to the end. Every decision is a pure function of the hello message
// and the batches seen so far: no clock, no randomness, no iteration over unordered sets,
// so the two graded executions produce identical orders.

import { LAMPORTS_PER_SOL, runBot, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

/** Entry sizing: never more than this on one coin (the 1%-of-reserve cap may allow less). */
const STAKE_SOL = 0.2;
/** A buy below this is not worth its fees, and does not count toward the round-trip bar. */
const MIN_BUY_SOL = 0.02;
/** Slippage tolerance on buys; sells go out wide open so an exit is never refused. */
const BUY_SLIP_BPS = 1500;
const SELL_SLIP_BPS = 10_000;

/** A curve younger than this is mostly bundled launch flow; older than this it is stale. */
const MIN_AGE_SLOTS = 120;
const MAX_AGE_SLOTS = 4000;
/** Tape evidence a mint needs before either trigger may fire. */
const MIN_TRADES = 20;
const MIN_BUYERS = 5;
const MIN_NET_INFLOW_SOL = 2.0;
const MAX_TOP_BUYER_SHARE = 0.7;
/** Real SOL reserve bounds at entry: enough traction, not already near completion. */
const MIN_REAL_QUOTE_SOL = 2;
const MAX_REAL_QUOTE_SOL = 80;
/** Momentum trigger: price versus first print, and versus its own peak. */
const MOM_UP = 1.15;
const MOM_MAX_UP = 2.2;
const MOM_NEAR_HIGH = 0.95;
/** DipSnap trigger: a real run, a hard dip from the peak, then a recovery off the low. */
const DIP_RAN = 1.3;
const DIP_DEPTH = 0.65;
const DIP_RECOVER = 1.1;

/** Exits, against the position's cost (value is the curve's simulated sell-out). */
const STOP_LOSS = 0.85;
const TAKE_PROFIT = 1.25;
const TRAIL_ARM = 1.08;
const TRAIL_DROP = 0.9;
const TIME_STOP_SLOTS = 1800;
const TIME_STOP_MAX_RATIO = 1.02;
/** After an exit the same mint rests this long; at most this many entries per mint. */
const COOLDOWN_SLOTS = 500;
const MAX_ENTRIES_PER_MINT = 2;

interface Tape {
  firstPrice: number;
  peakPrice: number;
  lowAfterPeak: number;
  trades: number;
  buySol: number;
  sellSol: number;
  topBuyerSol: number;
  buyers: Map<Pubkey, number>;
  entries: number;
  cooldownUntil: number;
}

interface Held {
  sinceSlot: number;
  peakRatio: number;
}

/** Every mint seen, in first-seen order (a Map keeps insertion order in both executions). */
const tapes = new Map<Pubkey, Tape>();
/** Positions the bot opened itself, by mint, with the slot and best value ratio seen. */
const held = new Map<Pubkey, Held>();

function priceOf(vq: bigint, vt: bigint): number {
  return Number(vq) / Number(vt);
}

/** What selling `tokens` into the curve would return now, in lamports (before fees). */
function sellOut(vq: bigint, vt: bigint, tokens: bigint): number {
  const q = Number(vq);
  const t = Number(vt);
  const n = Number(tokens);
  return (q * n) / (t + n);
}

/** Fold one batch's events into the tapes. CreateEvent opens a tape; TradeEvents extend it. */
function watchBatch(batch: { events: readonly { event: string; mint: Pubkey; slot: number }[] }): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const c = e as unknown as { virtual_quote_reserves: string; virtual_token_reserves: string };
      if (!tapes.has(e.mint)) {
        const p = priceOf(BigInt(c.virtual_quote_reserves), BigInt(c.virtual_token_reserves));
        tapes.set(e.mint, {
          firstPrice: p,
          peakPrice: p,
          lowAfterPeak: p,
          trades: 0,
          buySol: 0,
          sellSol: 0,
          topBuyerSol: 0,
          buyers: new Map<Pubkey, number>(),
          entries: 0,
          cooldownUntil: -1,
        });
      }
      continue;
    }
    if (e.event !== 'TradeEvent') continue;
    const t = e as unknown as {
      virtual_quote_reserves: string;
      virtual_token_reserves: string;
      sol_amount: string;
      is_buy: boolean;
      user: Pubkey;
    };
    const tape = tapes.get(e.mint);
    if (tape === undefined) continue;
    const p = priceOf(BigInt(t.virtual_quote_reserves), BigInt(t.virtual_token_reserves));
    const sol = Number(BigInt(t.sol_amount)) / SOL;
    tape.trades += 1;
    if (p > tape.peakPrice) {
      tape.peakPrice = p;
      tape.lowAfterPeak = p;
    } else if (p < tape.lowAfterPeak) {
      tape.lowAfterPeak = p;
    }
    if (t.is_buy) {
      tape.buySol += sol;
      const mine = (tape.buyers.get(t.user) ?? 0) + sol;
      tape.buyers.set(t.user, mine);
      if (mine > tape.topBuyerSol) tape.topBuyerSol = mine;
    } else {
      tape.sellSol += sol;
    }
  }
}

/** The two entry triggers, read off one mint's tape at the current slot. */
function entrySignal(tape: Tape, price: number, slot: number, createdSlot: number): boolean {
  const age = slot - createdSlot;
  if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) return false;
  if (tape.trades < MIN_TRADES || tape.buyers.size < MIN_BUYERS) return false;
  if (tape.buySol - tape.sellSol < MIN_NET_INFLOW_SOL) return false;
  if (tape.buySol > 0 && tape.topBuyerSol / tape.buySol > MAX_TOP_BUYER_SHARE) return false;
  const momentum =
    price >= tape.firstPrice * MOM_UP &&
    price <= tape.firstPrice * MOM_MAX_UP &&
    price >= tape.peakPrice * MOM_NEAR_HIGH;
  const dipsnap =
    tape.peakPrice >= tape.firstPrice * DIP_RAN &&
    price <= tape.peakPrice * DIP_DEPTH &&
    price >= tape.lowAfterPeak * DIP_RECOVER;
  return momentum || dipsnap;
}

await runBot({
  onBatch(state, batch) {
    watchBatch(batch);
    const { caps } = state.hello;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    let slots = caps.max_open_positions - state.committedPositionCount();
    const orders: OrderInput[] = [];

    // Forget positions that are gone (sold, completed or written off) and rest those mints.
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) {
        held.delete(mint);
        const tape = tapes.get(mint);
        if (tape !== undefined) tape.cooldownUntil = state.slot + COOLDOWN_SLOTS;
      }
    }

    // Exits first: a sell decided this batch is worth more than a fresh buy.
    for (const [mint, pos] of state.positions) {
      const mine = held.get(mint);
      if (mine === undefined) {
        // A position the bot did not open in this session's bookkeeping: adopt and watch it.
        held.set(mint, { sinceSlot: state.slot, peakRatio: 1 });
        continue;
      }
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const value = sellOut(curve.virtual_quote_reserves, curve.virtual_token_reserves, pos.token_amount);
      const ratio = value / Number(pos.cost_lamports);
      if (ratio > mine.peakRatio) mine.peakRatio = ratio;
      const heldSlots = state.slot - mine.sinceSlot;
      const exit =
        ratio <= STOP_LOSS ||
        ratio >= TAKE_PROFIT ||
        (mine.peakRatio >= TRAIL_ARM && ratio <= mine.peakRatio * TRAIL_DROP) ||
        (heldSlots > TIME_STOP_SLOTS && ratio < TIME_STOP_MAX_RATIO);
      if (!exit || orders.length >= caps.max_orders_per_batch) continue;
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: SELL_SLIP_BPS,
      });
    }

    // Entries: one decision per mint per batch, in the order the batch's events name them.
    const seen = new Set<Pubkey>();
    for (const e of batch.events) {
      if (orders.length >= caps.max_orders_per_batch || slots <= 0) break;
      if (seen.has(e.mint)) continue;
      seen.add(e.mint);
      if (state.positions.has(e.mint)) continue;
      const tape = tapes.get(e.mint);
      const curve = state.curves.get(e.mint);
      if (tape === undefined || curve === undefined || curve.complete) continue;
      if (curve.created_slot === null || tape.entries >= MAX_ENTRIES_PER_MINT) continue;
      if (state.slot < tape.cooldownUntil) continue;
      const realQuoteSol = Number(curve.real_quote_reserves) / SOL;
      if (realQuoteSol < MIN_REAL_QUOTE_SOL || realQuoteSol > MAX_REAL_QUOTE_SOL) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (!entrySignal(tape, price, state.slot, curve.created_slot)) continue;
      const cap = state.maxBuyLamports(e.mint);
      const amount = cap < BigInt(Math.floor(STAKE_SOL * SOL)) ? cap : BigInt(Math.floor(STAKE_SOL * SOL));
      if (amount < BigInt(Math.floor(MIN_BUY_SOL * SOL))) continue;
      if (free < amount + tx) continue;
      orders.push({ side: 'buy', mint: e.mint, quote_lamports: amount, max_slippage_bps: BUY_SLIP_BPS });
      free -= amount + tx;
      slots -= 1;
      tape.entries += 1;
      held.set(e.mint, { sinceSlot: state.slot, peakRatio: 1 });
    }
    return orders;
  },
});
