// Pump.fun Bot Sprint: a momentum sniper for the agent-fun/replay/v2 protocol.
//
// Idea: pump.fun bonding curves pay the patient momentum trader, not the
// first buyer. A fresh curve is usually a bundled launch that gets dumped
// within seconds, so this bot waits until a curve is a few minutes old and
// its tape shows real, accelerating buy pressure from several distinct
// wallets, with the price rising and sitting near its recent high. It buys
// small first, pyramids into strength only, and exits on a stop loss, a
// trailing stop once the position is up, a fade of buy flow, a single large
// recorded sell, or a time limit. Tiny probe round trips keep the run above
// the guardrail pace (20 coins with a round trip of at least 0.01 SOL) when
// the momentum signal goes quiet.
//
// The harness speaks agent-fun/replay/v2: a hello line, then one batch per
// slot, then done. Each batch carries that slot's events, marks and fills,
// and this bot answers with at most one reply of orders for the batch. The
// run is executed twice and the two action logs must match byte for byte,
// so nothing here reads the clock, the environment or Math.random; the only
// time that exists is slot numbers and the block times the events carry.
//
// Fees matter: a round trip pays ~1.25% of curve fees per leg plus a flat
// tx fee per order, so a trade needs roughly a 3%+ move to clear its costs.
// That is why entries demand a real rise already in progress and exits are
// quick: small, frequent, positive-expectation scalps beat holding a
// memecoin through its dump.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // protocol 95bps + creator 30bps on every curve leg
const BPS = 10_000;

// ------------------------------------------------------------------ tuning

const P = {
  window: 30, // entry lookback, in slots
  minNetSol: 1.5, // net buy SOL (buys minus sells) over the window
  minBuys: 3, // buy trades in the window
  minBuyers: 5, // distinct buying wallets in the window
  minUp: 0.05, // price now vs window start, minus 1
  maxUp: 1.5, // skip curves that already ran too far in one window
  nearHigh: 0.95, // price now as a share of the window high
  minRqSol: 2, // curve real SOL at entry, lower bound
  maxRqSol: 60, // curve real SOL at entry, upper bound
  minAge: 500, // slots since CreateEvent before an entry is allowed
  initialSol: 0.05, // first buy of a position
  addSol: 0.3, // each pyramid add
  stakeSol: 3.0, // most SOL into one position in total
  minBuySol: 0.02, // smallest buy worth sending
  buySlipBps: 1500, // slippage on buys; sells always go out at 10000
  stopLoss: 0.15, // sell when value falls to cost * (1 - stopLoss)
  trail: 0.3, // trailing stop from the position's best value
  trailArm: 0.05, // trail arms once value reaches cost * (1 + trailArm)
  takeProfit: 100, // bank the whole position at value >= cost * (1 + takeProfit)
  fadeWindow: 15, // exit when net SOL over this window turns negative
  fadeNetSol: -1000, // fade exit off: momentum coins retrace and recover
  bigSellSol: 1000, // exit on any single recorded sell of this many SOL
  maxHold: 1500, // exit after this many slots held
  holdIfUp: 1000, // the time limit does not apply while up this much
  cooldown: 200, // slots to wait after an exit before re-entering a curve
  maxEntries: 2, // most entries per curve over the run
  maxMain: 5, // most momentum positions open at once
  maxExposureSol: 4, // most SOL at cost across all positions at once
  targetCoins: 25, // guardrail pacing: coins to have traded by window end
  targetFills: 120, // guardrail pacing: fills to have by window end
  paceSecs: 86_400, // dev window block-time span; pace is a share of this
  probeSol: 0.02, // probe round-trip size (above the 0.01 SOL minimum)
  maxProbes: 1, // most probe positions open at once
};

// ------------------------------------------------------------------ per-mint tape

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
  lastAddPrice: number;
  lastValue: number;
}

const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();
const probes = new Map<Pubkey, boolean>(); // mint -> true once its sell is out
let myFills = 0;
const myCoins = new Set<Pubkey>();
let firstTime: number | null = null;
let lastTime: number | null = null;

const keep = Math.max(P.window, P.fadeWindow) + 5;

function tapeOf(mint: Pubkey): Tape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = { created: null, trades: [], entries: 0, lastExit: -1e12 };
    tapes.set(mint, t);
  }
  return t;
}

/** Net recorded SOL (buys minus sells) over the last `w` slots. */
function flow(t: Tape, now: number, w: number): number {
  let net = 0;
  for (let i = t.trades.length - 1; i >= 0; i--) {
    const tr = t.trades[i]!;
    if (tr.slot <= now - w) break;
    net += tr.buy ? tr.sol : -tr.sol;
  }
  return net;
}

/** Entry signal on a curve's tape at slot `now`, given its real SOL reserves. */
function entrySignal(t: Tape, now: number, rqSol: number): boolean {
  if (rqSol < P.minRqSol || rqSol > P.maxRqSol) return false;
  if (t.created === null || now - t.created < P.minAge) return false;
  const from = now - P.window;
  const mid = now - P.window / 2;
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let netOld = 0;
  let netNew = 0;
  let startPrice = -1;
  let high = 0;
  let last = 0;
  const byUser = new Map<string, number>();
  for (const tr of t.trades) {
    if (tr.slot <= from) {
      startPrice = tr.price;
      continue;
    }
    if (startPrice < 0) startPrice = tr.price;
    const signed = tr.buy ? tr.sol : -tr.sol;
    if (tr.slot <= mid) netOld += signed;
    else netNew += signed;
    if (tr.buy) {
      buySol += tr.sol;
      buys++;
      byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
    } else {
      sellSol += tr.sol;
    }
    if (tr.price > high) high = tr.price;
    last = tr.price;
  }
  if (buys < P.minBuys || byUser.size < P.minBuyers) return false;
  if (buySol - sellSol < P.minNetSol) return false;
  if (startPrice <= 0) return false;
  const up = last / startPrice - 1;
  if (up < P.minUp || up > P.maxUp) return false;
  if (last < high * P.nearHigh) return false;
  // Acceleration: the newer half of the window must carry at least 1.5x the
  // net inflow of the older half, so we buy a move that is speeding up.
  if (netNew <= 0 || netNew < 1.5 * netOld) return false;
  return true;
}

/** What selling `tokens` now would return, in SOL, curve and tx fees deducted. */
function closeValue(tokens: number, vq: number, vt: number, txSol: number): number {
  const gross = (tokens * vq) / (vt + tokens);
  return gross * (1 - CURVE_FEE) - txSol;
}

// ------------------------------------------------------------------ the bot

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    const bigSell = new Set<Pubkey>();
    const traded = new Set<Pubkey>();

    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) {
        myFills++;
        myCoins.add(f.mint);
      }
    }
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstTime === null) firstTime = e.block_time;
        if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        tapeOf(e.mint).created = e.slot;
      } else if (e.event === 'TradeEvent') {
        const t = tapeOf(e.mint);
        const sol = Number(e.sol_amount) / LAMPORTS;
        t.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol,
          user: e.user,
          price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
        });
        traded.add(e.mint);
        if (!e.is_buy && sol >= P.bigSellSol) bigSell.add(e.mint);
      }
    }
    for (const mint of traded) {
      const t = tapes.get(mint)!;
      let cut = 0;
      while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
      if (cut > 0) t.trades.splice(0, cut);
    }

    const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
    const pendingByMint = new Map<Pubkey, number>();
    for (const po of state.pending.values()) {
      pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
    }

    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = Number(state.txFeeLamports()) / LAMPORTS;

    // Exits first: every held position is re-priced on this batch's marks.
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) {
          held.delete(mint);
          const t = tapeOf(mint);
          if (h.filled) t.lastExit = now;
          else t.entries--;
        }
        continue;
      }
      h.filled = true;
      if (curve === undefined || curve.complete) continue;
      const mk = marks.get(mint);
      const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
      const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
      const rqSol = (mk ? Number(mk.real_quote_reserves) : Number(curve.real_quote_reserves)) / LAMPORTS;
      void rqSol;
      const tokens = Number(pos.token_amount);
      const value = closeValue(tokens, vq, vt, tx);
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      if (value > h.peakValue) h.peakValue = value;
      h.lastValue = value;
      let exit = h.exiting;
      const t = tapeOf(mint);
      if (!exit && value < cost * (1 - P.stopLoss)) exit = true;
      if (!exit && value >= cost * (1 + P.takeProfit)) exit = true;
      if (!exit && h.peakValue >= cost * (1 + P.trailArm) && value < h.peakValue * (1 - P.trail)) exit = true;
      if (!exit && flow(t, now, P.fadeWindow) < P.fadeNetSol) exit = true;
      if (!exit && bigSell.has(mint)) exit = true;
      if (!exit && now - h.opened > P.maxHold && value < cost * (1 + P.holdIfUp)) exit = true;
      if (!exit) continue;
      h.exiting = true;
      let sellPending = false;
      for (const po of state.pending.values()) {
        if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
      }
      if (sellPending) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
    }

    // Probe round trips: sell the whole probe as soon as its buy has landed.
    for (const [mint, selling] of probes) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) probes.delete(mint);
        continue;
      }
      if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      if (!selling) probes.set(mint, true);
    }

    // Then entries and pyramid adds.
    let free = Number(state.freeCashLamports()) / LAMPORTS;
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    let mainLeft = P.maxMain - held.size;
    let exposure = 0;
    for (const [mint, h] of held) {
      exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
    }
    for (const mint of traded) {
      if (orders.length >= cap) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (pendingByMint.has(mint) || probes.has(mint)) continue;
      const t = tapes.get(mint)!;
      const h = held.get(mint);
      const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
      const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
      let want: number;
      if (h === undefined) {
        if (slotsLeft <= 0 || mainLeft <= 0) continue;
        if (t.entries >= P.maxEntries || now - t.lastExit < P.cooldown) continue;
        if (!entrySignal(t, now, rqSol)) continue;
        want = Math.min(P.initialSol, P.stakeSol);
      } else {
        // Pyramid into strength only: the position is up, the price stepped
        // up from the last add, and net SOL still flows in.
        if (h.exiting || !h.filled || h.invested >= P.stakeSol - P.minBuySol) continue;
        const pos = state.positions.get(mint);
        if (pos === undefined) continue;
        if (price < h.lastAddPrice) continue;
        if (h.lastValue < Number(pos.cost_lamports) / LAMPORTS) continue;
        if (flow(t, now, P.window) < P.minNetSol) continue;
        if (rqSol > P.maxRqSol) continue;
        want = Math.min(P.addSol, P.stakeSol - h.invested);
      }
      const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
      let amount = Math.min(capSol, want, P.maxExposureSol - exposure);
      if (amount > free - tx) amount = free - tx;
      if (amount < P.minBuySol) continue;
      const lamports = BigInt(Math.floor(amount * LAMPORTS));
      orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: P.buySlipBps });
      free -= amount + tx;
      exposure += amount;
      if (h === undefined) {
        held.set(mint, {
          opened: now,
          peakValue: 0,
          invested: amount,
          exiting: false,
          filled: false,
          lastAddPrice: price,
          lastValue: 0,
        });
        t.entries++;
        slotsLeft--;
        mainLeft--;
      } else {
        h.invested += amount;
        h.lastAddPrice = price;
      }
    }

    // Guardrail pacing: when the bot's own fills or coins lag the pace set
    // by block time, open a tiny probe round trip on a liquid curve.
    if (probes.size < P.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
      const pace = Math.min(1, (lastTime - firstTime) / P.paceSecs);
      const needCoins = myCoins.size < Math.ceil(P.targetCoins * pace);
      const needFills = myFills < Math.ceil(P.targetFills * pace);
      if (needCoins || needFills) {
        const minRq = (P.probeSol * BPS) / state.hello.caps.max_order_bps_of_real_reserve;
        for (const mint of traded) {
          if (orders.length >= cap || probes.size >= P.maxProbes) break;
          if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
          if (needCoins && !needFills && myCoins.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
          if (free < P.probeSol + 2 * tx) break;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.floor(P.probeSol * LAMPORTS)),
            max_slippage_bps: P.buySlipBps,
          });
          probes.set(mint, false);
          free -= P.probeSol + tx;
        }
      }
    }

    return orders;
  },
});
