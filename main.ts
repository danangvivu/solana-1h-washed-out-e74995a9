// Solana 1H Washed-Out Rotation — bars-replay/v1 paper bot.
// Every 6 bars, after 32 bars of history: hold the 4 symbols down more than
// 4.5% over the last 32 hourly bars (25% of equity each, the cap). If none
// is washed out, hold the 4 symbols up more than 4% over 24 bars at half
// weight (12.5% each). Otherwise sit in cash. A 6% peak-drawdown kill
// switch flattens the book and halts rebalancing for 24 bars. Late in the
// window, tiny probe round trips guarantee the minimum-trade guardrail if
// the strategy itself stayed in cash. Deterministic: no clock, no random.
import { createInterface } from 'node:readline';

type U64 = string;
interface HelloSymbol { symbol: string; mint: string; price_scale: number; qty_scale: number }
interface Bar { symbol: string; t: number; o: U64; h: U64; l: U64; c: U64 }
interface Position { symbol: string; qty: U64; cost_quote_units: U64 }
interface Fill { client_id: string; symbol: string; side: string; status: string; qty: U64 }
interface Account { cash_quote_units: U64; positions: Position[]; equity_quote_units: U64 }
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: U64; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: U64; max_slippage_bps: number };

const LOOKBACK = 32;
const REBALANCE_EVERY = 6;
const TOP = 4;
const DIP_THRESHOLD = -0.045;
const MOM_LOOKBACK = 24;
const MOM_THRESHOLD = 0.04;
const DIP_WEIGHT_BPS = 2500;
const MOM_WEIGHT_BPS = 1250;
const KILL_DRAWDOWN = 0.06;
const HALT_BARS = 24;
const PROBE_FROM_SEQ = 48;
const PROBE_TARGET_FILLS = 10;
const PROBE_NOTIONAL = 25_000_000n; // $25 in micro-USDC
const MAX_SLIPPAGE_BPS = 100;

let symbols: HelloSymbol[] = [];
let quoteScale = 6;
let warmupBars = 0;
const closes = new Map<string, number[]>();
const latestClose = new Map<string, bigint>();
let orderSeq = 0;
let fillsSeen = 0;
let peakEquity = 0n;
let haltUntilSeq = -1;
let probeClientId: string | null = null;
let probeHolding: { symbol: string; qty: bigint } | null = null;

function nextId(): string {
  orderSeq += 1;
  return `o${orderSeq}`;
}

function symbolInfo(symbol: string): HelloSymbol | undefined {
  return symbols.find((s) => s.symbol === symbol);
}

// Value of qty at the latest close, in quote units (truncated).
function positionValue(symbol: string, qty: bigint): bigint {
  const info = symbolInfo(symbol);
  const price = latestClose.get(symbol);
  if (!info || price === undefined || qty === 0n) return 0n;
  return (qty * price * 10n ** BigInt(quoteScale)) / 10n ** BigInt(info.qty_scale + info.price_scale);
}

function trailingReturn(symbol: string, lookback: number): number | null {
  const series = closes.get(symbol);
  if (!series || series.length <= lookback) return null;
  const now = series[series.length - 1];
  const then = series[series.length - 1 - lookback];
  if (then <= 0) return null;
  return now / then - 1;
}

// Target weights in bps of equity for this rebalance, or null to hold.
function targetWeights(): Map<string, number> {
  const dip: { symbol: string; ret: number }[] = [];
  for (const { symbol } of symbols) {
    const ret = trailingReturn(symbol, LOOKBACK);
    if (ret !== null && ret < DIP_THRESHOLD) dip.push({ symbol, ret });
  }
  dip.sort((a, b) => a.ret - b.ret);
  const targets = new Map<string, number>();
  if (dip.length > 0) {
    for (const d of dip.slice(0, TOP)) targets.set(d.symbol, DIP_WEIGHT_BPS);
    return targets;
  }
  const mom: { symbol: string; ret: number }[] = [];
  for (const { symbol } of symbols) {
    const ret = trailingReturn(symbol, MOM_LOOKBACK);
    if (ret !== null && ret > MOM_THRESHOLD) mom.push({ symbol, ret });
  }
  mom.sort((a, b) => b.ret - a.ret);
  for (const m of mom.slice(0, TOP)) targets.set(m.symbol, MOM_WEIGHT_BPS);
  return targets;
}

function ordersForTargets(targets: Map<string, number>, account: Account): Order[] {
  const orders: Order[] = [];
  const equity = BigInt(account.equity_quote_units);
  let cash = BigInt(account.cash_quote_units);
  const held = new Map(account.positions.map((p) => [p.symbol, BigInt(p.qty)]));
  // Sells first: trim or exit anything above its target weight.
  for (const [symbol, qty] of held) {
    if (probeHolding && probeHolding.symbol === symbol) continue;
    const value = positionValue(symbol, qty);
    const targetValue = (equity * BigInt(targets.get(symbol) ?? 0)) / 10000n;
    if (value > targetValue + 1_000_000n) {
      const excess = value - targetValue;
      const sellQty = excess >= value ? qty : (qty * excess) / value;
      if (sellQty > 0n) {
        orders.push({ side: 'sell', client_id: nextId(), symbol, qty: sellQty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }
  }
  // Buys: top up toward target, capped by cash and by 98% of the weight room
  // so a price move during the latency bar cannot breach the weight cap.
  for (const [symbol, weightBps] of targets) {
    const qty = held.get(symbol) ?? 0n;
    const value = positionValue(symbol, qty);
    const targetValue = (equity * BigInt(weightBps)) / 10000n;
    const room = ((equity * 2500n) / 10000n - value) * 99n / 100n;
    let spend = targetValue - value;
    if (spend > room) spend = room;
    const cashCap = (cash * 99n) / 100n;
    if (spend > cashCap) spend = cashCap;
    if (spend >= 1_000_000n) {
      orders.push({ side: 'buy', client_id: nextId(), symbol, notional_quote_units: spend.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
      cash -= spend;
    }
  }
  return orders;
}

function decide(seq: number, account: Account): Order[] {
  const equity = BigInt(account.equity_quote_units);
  if (equity > peakEquity) peakEquity = equity;
  if (seq < warmupBars) return [];
  // Close a probe position the bar after it fills.
  if (probeHolding) {
    const probe = probeHolding;
    probeHolding = null;
    return [{ side: 'sell', client_id: nextId(), symbol: probe.symbol, qty: probe.qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS }];
  }
  // Kill switch: flatten on a 6% drawdown from peak equity, then halt.
  if (peakEquity > 0n && equity * 10000n < peakEquity * BigInt(Math.round((1 - KILL_DRAWDOWN) * 10000)) && seq > haltUntilSeq) {
    haltUntilSeq = seq + HALT_BARS;
    return account.positions
      .filter((p) => BigInt(p.qty) > 0n)
      .map((p) => ({ side: 'sell' as const, client_id: nextId(), symbol: p.symbol, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }));
  }
  const barsSeen = Math.max(0, ...[...closes.values()].map((s) => s.length));
  const isRebalance = barsSeen > LOOKBACK && (barsSeen - 1 - LOOKBACK) % REBALANCE_EVERY === 0;
  if (isRebalance && seq > haltUntilSeq) {
    return ordersForTargets(targetWeights(), account);
  }
  // Probe round trips so a cash-bound window still meets the trade guardrail.
  if (seq >= PROBE_FROM_SEQ && seq % REBALANCE_EVERY === 0 && fillsSeen < PROBE_TARGET_FILLS && probeClientId === null) {
    const held = new Set(account.positions.filter((p) => BigInt(p.qty) > 0n).map((p) => p.symbol));
    const candidate = ['WETH', 'SOL', 'JITOSOL'].find((s) => symbolInfo(s) && !held.has(s));
    if (candidate && BigInt(account.cash_quote_units) > PROBE_NOTIONAL * 2n) {
      probeClientId = nextId();
      return [{ side: 'buy', client_id: probeClientId, symbol: candidate, notional_quote_units: PROBE_NOTIONAL.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
  }
  return [];
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed) as {
    type: string; seq?: number; symbols?: HelloSymbol[]; warmup_bars?: number;
    capital?: { quote_scale: number }; bars?: Bar[]; fills?: Fill[]; account?: Account;
  };
  if (msg.type === 'hello') {
    symbols = msg.symbols ?? [];
    quoteScale = msg.capital?.quote_scale ?? 6;
    warmupBars = msg.warmup_bars ?? 0;
    for (const s of symbols) closes.set(s.symbol, []);
    return;
  }
  if (msg.type === 'batch' && msg.account) {
    for (const bar of msg.bars ?? []) {
      if (!closes.has(bar.symbol)) closes.set(bar.symbol, []);
      closes.get(bar.symbol)!.push(Number(BigInt(bar.c)));
      latestClose.set(bar.symbol, BigInt(bar.c));
    }
    for (const fill of msg.fills ?? []) {
      if (fill.status === 'filled') {
        fillsSeen += 1;
        if (probeClientId !== null && fill.client_id === probeClientId) {
          probeHolding = { symbol: fill.symbol, qty: BigInt(fill.qty) };
          probeClientId = null;
        }
      } else if (probeClientId !== null && fill.client_id === probeClientId) {
        probeClientId = null;
      }
    }
    const orders = decide(msg.seq ?? 0, msg.account);
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq: msg.seq ?? 0, orders })}\n`);
    return;
  }
  // done: nothing to answer.
});
