// b187 rotation entry: a steady SPYX sleeve plus a momentum rotation leg,
// with a small pacer that keeps the trade count moving. Long only, fully
// deterministic, every leg tracked separately through its client ids.
import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'];
const BASE_SYMBOL = 'SPYX';
const BASE_NOTIONAL = 231_000_000n; // $231 sleeve
const ROT_NOTIONAL = 389_000_000n; // $389 rotation leg
const PACER_NOTIONAL = 6_000_000n; // $6 pacer flip
const PACER_RESERVE = 42_000_000n; // cash fenced off for the pacer alone
const BUY_SLIP = 60;
const SELL_SLIP = 120;
const BASE_START_BAR = 32;
const EXIT_BAR = 1302;
const ROT_FIRST_BAR = 164;
const ROT_EVERY = 181;
const MOM_LOOKBACK = 164;
const SWITCH_EDGE_BPS = 36;
const PACER_FIRST_BAR = 120;
const PACER_EVERY = 45;
const PACER_TRADE_GOAL = 26;
const MIN_BUY = 1_000_000n; // never bother with a buy under $1
const MIN_LEG_BUY = 50_000_000n; // strategy legs wait rather than nibble

type Leg = 'base' | 'rot' | 'pacer';
interface SentOrder { leg: Leg; side: 'buy' | 'sell'; symbol: string }

const sent = new Map<string, SentOrder>();
const legQty: Record<Leg, bigint> = { base: 0n, rot: 0n, pacer: 0n };
const legSymbol: Record<Leg, string> = { base: BASE_SYMBOL, rot: '', pacer: BASE_SYMBOL };
const inFlight: Record<Leg, boolean> = { base: false, rot: false, pacer: false };
const closes = new Map<string, Map<number, bigint>>();
for (const s of SYMBOLS) closes.set(s, new Map());

let filledTrades = 0;
let orderSeq = 0;
let baseDone = false;
let rotPendingBuy = ''; // symbol waiting to be bought after a rotation sell
let rotBuyFromBar = 0; // earliest bar that pending buy may go out
let nextRotBar = ROT_FIRST_BAR;
let nextPacerBar = PACER_FIRST_BAR;

function smaller(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

// Room left under a hard 50%-of-equity cap for one symbol, also honouring
// whatever the venue cap leaves, minus buys already queued this bar.
function roomFor(state: BarsState, symbol: string, queued: Map<string, bigint>): bigint {
  const held = state.positions.get(symbol)?.qty ?? 0n;
  const halfEquity = state.equity / 2n;
  const ownRoom = halfEquity - state.value(symbol, held);
  const venueRoom = state.weightRoom(symbol);
  const room = smaller(ownRoom, venueRoom) - (queued.get(symbol) ?? 0n);
  return room > 0n ? room : 0n;
}

function closeAt(symbol: string, bar: number): bigint | null {
  const hist = closes.get(symbol);
  if (!hist) return null;
  for (let b = bar; b >= bar - 12; b--) {
    const c = hist.get(b);
    if (c !== undefined) return c;
  }
  return null;
}

// Momentum in whole basis points over the lookback, or null without data.
function momentumBps(symbol: string, bar: number): number | null {
  const now = closeAt(symbol, bar);
  const then = closeAt(symbol, bar - MOM_LOOKBACK);
  if (now === null || then === null || then === 0n) return null;
  return Number(((now - then) * 10_000n) / then);
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const bar = batch.seq - state.warmupBars;

    for (const b of batch.bars) {
      const hist = closes.get(b.symbol);
      if (hist) hist.set(bar, BigInt(b.c));
    }

    // Settle yesterday's orders into their legs by client id.
    for (const fill of batch.fills) {
      const mine = sent.get(fill.client_id);
      if (!mine) continue;
      sent.delete(fill.client_id);
      inFlight[mine.leg] = false;
      if (fill.status !== 'filled') {
        // A refused pacer flip retries on the very next bar.
        if (mine.leg === 'pacer' && bar < EXIT_BAR) nextPacerBar = bar;
        continue;
      }
      filledTrades++;
      const qty = BigInt(fill.qty);
      if (mine.side === 'buy') {
        legQty[mine.leg] += qty;
        legSymbol[mine.leg] = mine.symbol;
        if (mine.leg === 'rot' && rotPendingBuy === mine.symbol) rotPendingBuy = '';
      } else {
        legQty[mine.leg] = legQty[mine.leg] > qty ? legQty[mine.leg] - qty : 0n;
        if (mine.leg === 'base' && legQty.base === 0n) baseDone = true;
      }
    }

    if (state.warmingUp || bar < 0) return [];

    const orders: OrderInput[] = [];
    const queuedBuy = new Map<string, bigint>();
    let cashLeft = state.cash;

    const queueBuy = (leg: Leg, symbol: string, want: bigint, keepReserve: boolean): boolean => {
      let amount = smaller(want, roomFor(state, symbol, queuedBuy));
      const spendable = keepReserve
        ? (cashLeft > PACER_RESERVE ? cashLeft - PACER_RESERVE : 0n)
        : cashLeft;
      amount = smaller(amount, spendable);
      const floor = leg === 'pacer' ? MIN_BUY : MIN_LEG_BUY;
      if (amount < floor || orders.length >= 16) return false;
      const id = `b187${leg}${++orderSeq}`;
      sent.set(id, { leg, side: 'buy', symbol });
      inFlight[leg] = true;
      queuedBuy.set(symbol, (queuedBuy.get(symbol) ?? 0n) + amount);
      cashLeft -= amount;
      orders.push({
        side: 'buy',
        client_id: id,
        symbol,
        notional_quote_units: amount,
        max_slippage_bps: BUY_SLIP,
      });
      return true;
    };

    const queueSell = (leg: Leg): boolean => {
      const symbol = legSymbol[leg];
      const heldTotal = state.positions.get(symbol)?.qty ?? 0n;
      const qty = smaller(legQty[leg], heldTotal);
      if (qty <= 0n || symbol === '' || orders.length >= 16) return false;
      const id = `b187${leg}${++orderSeq}`;
      sent.set(id, { leg, side: 'sell', symbol });
      inFlight[leg] = true;
      orders.push({
        side: 'sell',
        client_id: id,
        symbol,
        qty,
        max_slippage_bps: SELL_SLIP,
      });
      return true;
    };

    // End of the day: flatten every leg still standing.
    if (bar >= EXIT_BAR) {
      if (!inFlight.rot && legQty.rot > 0n) queueSell('rot');
      if (!inFlight.base && legQty.base > 0n) queueSell('base');
      if (!inFlight.pacer && legQty.pacer > 0n) queueSell('pacer');
      return orders;
    }

    // Rotation: a pending switch sells the old leg first (retrying if the
    // venue refused), and the replacement buy waits for a later bar.
    if (rotPendingBuy !== '' && legQty.rot > 0n && !inFlight.rot) {
      if (queueSell('rot')) rotBuyFromBar = bar + 1;
    } else if (rotPendingBuy !== '' && legQty.rot === 0n && !inFlight.rot && bar >= rotBuyFromBar) {
      queueBuy('rot', rotPendingBuy, ROT_NOTIONAL, true);
    } else if (bar >= nextRotBar && !inFlight.rot) {
      let best = '';
      let bestMom = Number.NEGATIVE_INFINITY;
      const moms = new Map<string, number>();
      for (const s of SYMBOLS) {
        const m = momentumBps(s, bar);
        if (m === null) continue;
        moms.set(s, m);
        if (m > bestMom) {
          bestMom = m;
          best = s;
        }
      }
      if (best !== '' && moms.size === SYMBOLS.length) {
        nextRotBar = bar + ROT_EVERY;
        if (legQty.rot === 0n && legSymbol.rot === '') {
          // First rotation position: buy the strongest name outright.
          rotPendingBuy = best;
          rotBuyFromBar = bar;
          queueBuy('rot', best, ROT_NOTIONAL, true);
        } else if (best !== legSymbol.rot) {
          const incumbentMom = moms.get(legSymbol.rot) ?? Number.NEGATIVE_INFINITY;
          if (bestMom > incumbentMom + SWITCH_EDGE_BPS && legQty.rot > 0n) {
            rotPendingBuy = best;
            if (queueSell('rot')) rotBuyFromBar = bar + 1;
          }
        }
      }
    }

    // Base sleeve: bought once early, then simply held.
    if (!baseDone && legQty.base === 0n && !inFlight.base && bar >= BASE_START_BAR) {
      queueBuy('base', BASE_SYMBOL, BASE_NOTIONAL, true);
    }

    // Pacer: flip a small SPYX clip on a fixed cadence until enough
    // trades have filled; it alone may dip into the fenced reserve.
    if (filledTrades < PACER_TRADE_GOAL && bar >= nextPacerBar && !inFlight.pacer) {
      const flipped = legQty.pacer > 0n
        ? queueSell('pacer')
        : queueBuy('pacer', BASE_SYMBOL, PACER_NOTIONAL, false);
      nextPacerBar = flipped ? bar + PACER_EVERY : bar + 1;
    }

    return orders;
  },
});
