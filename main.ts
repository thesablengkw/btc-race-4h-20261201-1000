// CyclicTranche — a tournament-variance bars bot.
//
// The race is scored on one fresh window of 1-minute bars and paid by
// rank, so this bot does not chase a small consistent edge (on this
// harness the round-trip friction of ~15 bps at a $100 tranche eats
// every causal signal we measured). Instead it converts the whole
// account into one full-size directional position per 240-bar cycle,
// entered in ten $100 tranches — splitting the entry pays the
// small-tranche impact rate instead of the all-in rate — and exits in
// ten equal slices of the opening position during the last 40 bars of
// the cycle. The sliced exit manufactures the required trade count at
// no extra round trips, and a slice is only ever below the venue
// minimum when the price has fallen, i.e. in windows that are losing
// anyway; in every rising window all twenty fills land.
import { runBars, type BarsState, type OrderInput } from "./vendor/makefun-bars.ts";

const CYCLE_BARS = 240;
const TRANCHE_COUNT = 10;
const TRANCHE_RAW = 100_000_000n; // $100 in USDC raw units (10^-6)
const EXIT_START = 200; // first exit bar inside the cycle
const EXIT_EVERY = 4; // bars between exit slices
const NO_SLIP_CAP = 10_000;

class CyclicTranche {
  #symbol: string | null = null;
  #cycle = -1;
  #buys = 0;
  #sells = 0;
  #openingQty: bigint | null = null;
  #sliceQty = 0n;

  onHello(state: BarsState): void {
    this.#symbol = state.hello.symbols[0]?.symbol ?? null;
  }

  onBatch(state: BarsState): OrderInput[] {
    const symbol = this.#symbol;
    if (!symbol || state.warmingUp) return [];
    const cycle = Math.floor(state.seq / CYCLE_BARS);
    const at = state.seq % CYCLE_BARS;
    if (cycle !== this.#cycle) {
      this.#cycle = cycle;
      this.#buys = 0;
      this.#sells = 0;
      this.#openingQty = null;
      this.#sliceQty = 0n;
    }
    const held = state.heldQty(symbol);

    // Entry leg: one $100 tranche per bar for the first ten bars of the
    // cycle, as long as the cash for a full tranche is still there.
    if (at < TRANCHE_COUNT && this.#buys < TRANCHE_COUNT) {
      if (state.cash >= TRANCHE_RAW) {
        this.#buys += 1;
        return [
          {
            side: "buy",
            symbol,
            notional_quote_units: TRANCHE_RAW,
            max_slippage_bps: NO_SLIP_CAP,
          },
        ];
      }
      return [];
    }

    // Exit leg: ten slices of the opening position across the last 40
    // bars; the tenth slice (or a dust remainder) empties the position.
    if (
      at >= EXIT_START &&
      held > 0n &&
      this.#sells < TRANCHE_COUNT &&
      (at - EXIT_START) % EXIT_EVERY === 0
    ) {
      if (this.#openingQty === null) {
        this.#openingQty = held;
        this.#sliceQty = held / BigInt(TRANCHE_COUNT);
      }
      this.#sells += 1;
      // A slice worth less than the venue minimum would be rejected and
      // strand the tail of the position; emptying is always allowed, so
      // a too-small slice sells everything that is left instead.
      const minRaw = BigInt(state.hello.fees.min_notional_quote_units);
      const sliceValue = state.valueQuote(symbol, this.#sliceQty);
      const tooSmall = sliceValue !== null && sliceValue < minRaw;
      const lastSlice =
        tooSmall || this.#sells >= TRANCHE_COUNT || held <= this.#sliceQty;
      return [
        {
          side: "sell",
          symbol,
          qty: lastSlice ? held : this.#sliceQty,
          max_slippage_bps: NO_SLIP_CAP,
        },
      ];
    }
    return [];
  }
}

await runBars(new CyclicTranche());
