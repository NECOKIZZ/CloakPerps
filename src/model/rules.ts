/**
 * Cloaked Perps: the rules a position note obeys, as plain code (docs/SPEC.md, sections 5 to 8).
 *
 * This is the reference the circuits will be checked against. It works in floating point for now, so the simulation
 * can use it; the circuit-grade version (integers, fixed rounding) follows the same formulas.
 *
 * Units: prices and USD amounts as plain numbers, sizes in coins. Funding totals are cumulative USD owed per coin by
 * one side of a market (above zero: that side pays; below zero: it receives).
 */

export type Side = 1 | -1; // 1 long, -1 short

export interface Market {
  symbol: string;
  /** Highest leverage a position may open at: notional at entry over deposit. */
  maxLeverage: number;
  /** G: the sudden move past a stop, as a share of price, that a deposit must always be able to absorb. */
  gap: number;
  /** The most of a deposit a trader may lose at their stop (the rest is the safety deposit). */
  maxLossShare: number;
  /** Fee on each open and each close, on notional, in basis points. */
  feeBps: number;
  /** Width of a stop-book bucket, in basis points of price. */
  bucketBps: number;
}

/** No market opens above this at launch, whatever its own cap (docs/SPEC.md, section 5). */
export const LAUNCH_MAX_LEVERAGE = 10;

/** Values marked (sim) in the spec, set from docs/SIM-GAPS.md. */
export const MARKETS: Record<string, Market> = {
  // BTC moved at most 5.4% within 5 s since 2023 (Oct 10 2025): G 5%.
  BTC: { symbol: "BTC", maxLeverage: 10, gap: 0.05, maxLossShare: 0.8, feeBps: 5, bucketBps: 25 },
  ETH: { symbol: "ETH", maxLeverage: 10, gap: 0.05, maxLossShare: 0.8, feeBps: 5, bucketBps: 25 },
  // SOL moved up to 27% within 5 s on its worst day (docs/SIM-GAPS.md): G 8%, leverage 8x.
  SOL: { symbol: "SOL", maxLeverage: 8, gap: 0.08, maxLossShare: 0.8, feeBps: 5, bucketBps: 25 },
  HYPE: { symbol: "HYPE", maxLeverage: 5, gap: 0.08, maxLossShare: 0.8, feeBps: 5, bucketBps: 25 },
};

export interface OpenRequest {
  side: Side;
  /** An optional take-profit price, on the winning side of the entry (section 5). */
  takeProfit?: number;
  /** Size in coins. */
  size: number;
  /** The fill price at open. */
  entry: number;
  /** The trader's stop price, on the losing side of the entry. */
  stop: number;
  /** USD locked for this position, after the open fee. */
  deposit: number;
}

export function notional(size: number, price: number): number {
  return size * price;
}

export function fee(m: Market, size: number, price: number): number {
  return (notional(size, price) * m.feeBps) / 1e4;
}

/** What the trader loses if the stop fills exactly at the stop, before fees. */
export function lossAtStop(r: Pick<OpenRequest, "side" | "size" | "entry" | "stop">): number {
  return r.size * Math.abs(r.entry - r.stop);
}

/**
 * The most of a deposit a trader may lose at their stop: min(maxLossShare, 1 - leverage * G). At or below zero, the
 * leverage is too high for this market's gap.
 */
export function maxLossShareAt(m: Market, leverage: number): number {
  return Math.min(m.maxLossShare, 1 - leverage * m.gap);
}

export type OpenCheck = { ok: true; leverage: number } | { ok: false; reason: string };

/** Whether an open obeys section 5. */
export function checkOpen(m: Market, r: OpenRequest): OpenCheck {
  if (!(r.size > 0 && r.entry > 0 && r.stop > 0 && r.deposit > 0)) return { ok: false, reason: "non-positive input" };
  if (r.side === 1 ? r.stop >= r.entry : r.stop <= r.entry) return { ok: false, reason: "stop not on the losing side" };
  if (r.takeProfit !== undefined && (r.side === 1 ? r.takeProfit <= r.entry : r.takeProfit >= r.entry)) {
    return { ok: false, reason: "take-profit not on the winning side" };
  }
  const leverage = notional(r.size, r.entry) / r.deposit;
  if (leverage > Math.min(m.maxLeverage, LAUNCH_MAX_LEVERAGE)) return { ok: false, reason: "leverage above the market's cap" };
  const share = maxLossShareAt(m, leverage);
  if (share <= 0) return { ok: false, reason: "leverage too high for the market's gap" };
  const worst = lossAtStop(r) + fee(m, r.size, r.stop);
  if (worst > share * r.deposit) return { ok: false, reason: "stop too far for the deposit" };
  return { ok: true, leverage };
}

/**
 * The smallest deposit that makes an open valid. From the three rules:
 *   D >= notional / maxLeverage
 *   D >= (loss + fee) / maxLossShare           (lose at most maxLossShare of D at the stop)
 *   D >= loss + fee + notional * G             (what's left after the stop covers a gap of G)
 * (the third is "loss + fee <= (1 - leverage * G) * D" with leverage = notional / D).
 */
export function minDeposit(m: Market, r: Omit<OpenRequest, "deposit">): number {
  const n = notional(r.size, r.entry);
  const worst = lossAtStop(r) + fee(m, r.size, r.stop);
  return Math.max(n / Math.min(m.maxLeverage, LAUNCH_MAX_LEVERAGE), worst / m.maxLossShare, worst + n * m.gap);
}

// ---------------------------------------------------------------------------------------------------------------
// Stops that move with funding (section 7)
// ---------------------------------------------------------------------------------------------------------------

/** The stop as a note stores it: relative to its side's funding total at open. */
export function storedLevel(side: Side, stop: number, fundingAtOpen: number): number {
  return side === 1 ? stop - fundingAtOpen : stop + fundingAtOpen;
}

/** Where a stored level stands now, given the side's funding total now. */
export function effectiveStop(side: Side, level: number, fundingNow: number): number {
  return side === 1 ? level + fundingNow : level - fundingNow;
}

/** Whether a mark price has reached a stored level. */
export function stopHit(side: Side, level: number, fundingNow: number, mark: number): boolean {
  const s = effectiveStop(side, level, fundingNow);
  return side === 1 ? mark <= s : mark >= s;
}

/**
 * Whether a mark price has reached a take-profit. A take-profit is a plain price: unlike the stop it doesn't move with
 * funding, because it only ever closes a position in profit and never protects anyone else's money.
 */
export function takeProfitHit(side: Side, takeProfit: number, mark: number): boolean {
  return side === 1 ? mark >= takeProfit : mark <= takeProfit;
}

/**
 * A take-profit, moved onto a bucket edge toward the entry (a long's down, a short's up): it may fire a little sooner
 * than asked, never later.
 */
export function roundTakeProfit(m: Market, side: Side, takeProfit: number): number {
  return roundStop(m, (side === 1 ? -1 : 1) as Side, takeProfit);
}

// ---------------------------------------------------------------------------------------------------------------
// Closing (section 8)
// ---------------------------------------------------------------------------------------------------------------

export interface Position extends OpenRequest {
  /** The side's funding total at open. */
  fundingAtOpen: number;
}

export interface Settlement {
  /** USD back to the trader, as a new note. */
  payout: number;
  /** What the position lost beyond its deposit: the backup fund pays it (section 6). */
  deficit: number;
  pnl: number;
  funding: number;
  fee: number;
}

/** A close (or a stop) filled at `price`, with the side's funding total at `fundingNow`. */
export function settle(m: Market, p: Position, price: number, fundingNow: number): Settlement {
  const pnl = p.side * p.size * (price - p.entry);
  const funding = p.size * (fundingNow - p.fundingAtOpen);
  const f = fee(m, p.size, price);
  const equity = p.deposit + pnl - funding - f;
  return { payout: Math.max(0, equity), deficit: Math.max(0, -equity), pnl, funding, fee: f };
}

// ---------------------------------------------------------------------------------------------------------------
// Stop book buckets (section 5)
// ---------------------------------------------------------------------------------------------------------------

/** The bucket a stored level falls in: log-spaced steps of bucketBps. */
export function bucketOf(m: Market, level: number): number {
  return Math.floor(Math.log(level) / Math.log1p(m.bucketBps / 1e4));
}

/** The lower edge of a bucket. */
export function bucketPrice(m: Market, bucket: number): number {
  return Math.exp(bucket * Math.log1p(m.bucketBps / 1e4));
}

/**
 * A trader's stop, moved onto a bucket edge toward the entry: a long's stop rounds up, a short's down. Rounding toward
 * the entry only ever shrinks the loss at the stop, so a valid open stays valid.
 */
export function roundStop(m: Market, side: Side, stop: number): number {
  const b = bucketOf(m, stop);
  const lo = bucketPrice(m, b);
  if (side === -1) return lo;
  return Math.abs(lo - stop) < 1e-9 * stop ? lo : bucketPrice(m, b + 1);
}
