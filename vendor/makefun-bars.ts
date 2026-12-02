// Minimal bars-replay/v1 wire client, written for this entry.
// Speaks the agent-fun/bars-replay/v1 line protocol on stdio: the harness
// sends one JSON message per line (hello, then one batch per bar, then
// done) and the bot answers each batch with one reply line of orders.
import { createInterface } from "node:readline";

export type U64 = string;
export type Side = "buy" | "sell";

export interface HelloSymbol {
  symbol: string;
  mint: string;
  price_scale: number;
  qty_scale: number;
}

export interface Hello {
  type: "hello";
  protocol: string;
  seed: U64;
  symbols: HelloSymbol[];
  capital: { quote: "USDC"; quote_scale: number; quote_units: U64 };
  bar_interval: string;
  first_close_ms: number;
  caps: {
    max_open_positions: number;
    max_orders_per_bar: number;
    max_weight_bps: number;
    shorts: false;
    leverage: false;
  };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: U64 };
  latency_bars: 1;
  warmup_bars?: number;
}

export interface Bar {
  symbol: string;
  t: number;
  o: U64;
  h: U64;
  l: U64;
  c: U64;
  v: U64 | null;
  o_depth: U64[];
  c_depth: U64[];
}

export interface Position {
  symbol: string;
  qty: U64;
  cost_quote_units: U64;
}

export interface Account {
  cash_quote_units: U64;
  positions: Position[];
  equity_quote_units: U64;
}

export interface Fill {
  client_id: string;
  symbol: string;
  side: Side;
  status: "filled" | "rejected";
  reason: string | null;
  decided_bar: number;
  fill_bar: number;
  price: U64;
  qty: U64;
  notional_quote_units: U64;
  fee_quote_units: U64;
}

export interface Batch {
  type: "batch";
  seq: number;
  t: number;
  bars: Bar[];
  fills: Fill[];
  account: Account;
}

export interface Done {
  type: "done";
  seq: number;
  reason: "end_of_data" | "aborted";
  account: Account;
}

export type Amount = bigint | string | number;

export interface BuyInput {
  side: "buy";
  symbol: string;
  notional_quote_units: Amount;
  max_slippage_bps: number;
  client_id?: string;
}

export interface SellInput {
  side: "sell";
  symbol: string;
  qty: Amount;
  max_slippage_bps: number;
  client_id?: string;
}

export type OrderInput = BuyInput | SellInput;

interface WireOrder {
  side: Side;
  client_id: string;
  symbol: string;
  notional_quote_units?: U64;
  qty?: U64;
  max_slippage_bps: number;
}

function asU64(value: Amount): U64 {
  const v = typeof value === "bigint" ? value : BigInt(value);
  if (v < 0n) throw new Error("negative amount");
  return v.toString();
}

// Running view of the account the harness reports after every batch.
export class BarsState {
  readonly hello: Hello;
  seq = -1;
  t = -1;
  account: Account;
  cash: bigint;
  equity: bigint;
  readonly positions = new Map<string, { qty: bigint; cost: bigint }>();
  readonly latest = new Map<string, Bar>();
  readonly symbols = new Map<string, HelloSymbol>();
  readonly warmupBars: number;
  #counter = 0;

  constructor(hello: Hello) {
    this.hello = hello;
    this.warmupBars = hello.warmup_bars ?? 0;
    this.cash = this.equity = BigInt(hello.capital.quote_units);
    this.account = {
      cash_quote_units: hello.capital.quote_units,
      positions: [],
      equity_quote_units: hello.capital.quote_units,
    };
    for (const s of hello.symbols) this.symbols.set(s.symbol, s);
  }

  get warmingUp(): boolean {
    return this.warmupBars > 0 && this.seq < this.warmupBars;
  }

  close(symbol: string): bigint | null {
    const bar = this.latest.get(symbol);
    return bar ? BigInt(bar.c) : null;
  }

  heldQty(symbol: string): bigint {
    return this.positions.get(symbol)?.qty ?? 0n;
  }

  // Quote value (USDC raw units) of a quantity at the latest close, or
  // null before the symbol's first bar. Scales come from the hello, so
  // this stays right across symbols with different price/qty scales.
  valueQuote(symbol: string, qty: bigint): bigint | null {
    const price = this.close(symbol);
    const meta = this.symbols.get(symbol);
    if (price === null || !meta) return null;
    const shift = BigInt(meta.price_scale + meta.qty_scale - 6);
    return (qty * price) / 10n ** shift;
  }

  clientId(): string {
    this.#counter += 1;
    return `ord-${this.#counter}`;
  }

  applyBatch(batch: Batch): void {
    this.seq = batch.seq;
    this.t = batch.t;
    this.#absorb(batch.account);
    for (const bar of batch.bars) this.latest.set(bar.symbol, bar);
  }

  applyDone(done: Done): void {
    this.#absorb(done.account);
  }

  #absorb(account: Account): void {
    this.account = account;
    this.cash = BigInt(account.cash_quote_units);
    this.equity = BigInt(account.equity_quote_units);
    this.positions.clear();
    for (const p of account.positions) {
      this.positions.set(p.symbol, {
        qty: BigInt(p.qty),
        cost: BigInt(p.cost_quote_units),
      });
    }
  }

  toWire(input: OrderInput): WireOrder {
    const base = {
      side: input.side,
      client_id: input.client_id ?? this.clientId(),
      symbol: input.symbol,
      max_slippage_bps: input.max_slippage_bps,
    };
    if (input.side === "buy") {
      return { ...base, notional_quote_units: asU64(input.notional_quote_units) };
    }
    return { ...base, qty: asU64(input.qty) };
  }
}

export interface Bot {
  onHello?(state: BarsState): void | Promise<void>;
  onBatch(
    state: BarsState,
    batch: Batch,
  ): readonly OrderInput[] | void | null | undefined | Promise<readonly OrderInput[] | void | null | undefined>;
  onDone?(state: BarsState, done: Done): void | Promise<void>;
}

// Drive a bot through one full replay: hello, batches, done.
export async function runBars(bot: Bot): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let state: BarsState | null = null;
  for await (const line of lines) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line) as Hello | Batch | Done;
    if (msg.type === "hello") {
      state = new BarsState(msg);
      await bot.onHello?.(state);
    } else if (msg.type === "batch") {
      if (!state) throw new Error("batch before hello");
      state.applyBatch(msg);
      const picked = (await bot.onBatch(state, msg)) ?? [];
      const orders = picked.map((o) => state!.toWire(o));
      process.stdout.write(
        JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n",
      );
    } else if (msg.type === "done") {
      if (state) {
        state.applyDone(msg);
        await bot.onDone?.(state, msg);
      }
      break;
    }
  }
}
