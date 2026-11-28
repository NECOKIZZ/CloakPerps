/**
 * The open rules in exact integers, as circuits/lib/rules.circom and contracts/CloakPerps.sol compute them. The
 * floating-point twin, used by the simulations, is src/model/rules.ts.
 *
 * Units: usd6 (1e-6 USD) for amounts, usd6 per coin for prices, lots for sizes, K lots per coin.
 */
import type { Order } from "./notes.ts";

export interface MarketParams {
  /** Lots per coin. */
  K: bigint;
  maxLev: bigint;
  maxLossBps: bigint;
  gapBps: bigint;
  feeBps: bigint;
}

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

/** The fee on a notional of lots at px: lots * px * feeBps / (1e4 * K), rounded up. */
export function feeOf(m: MarketParams, lots: bigint, px: bigint): bigint {
  return ceilDiv(lots * px * m.feeBps, 10_000n * m.K);
}

export type Check = { ok: true } | { ok: false; reason: string };

export function checkOpen(m: MarketParams, o: Order, deposit: bigint): Check {
  if (o.lots <= 0n || deposit <= 0n) return { ok: false, reason: "lots and deposit must be positive" };
  const sgn = o.side === 1n ? 1n : -1n;
  const diff = sgn * (o.limitPx - o.stopPx);
  if (diff < 1n) return { ok: false, reason: "stop not on the losing side" };
  if (o.tpPx !== 0n && sgn * (o.tpPx - o.limitPx) < 1n) return { ok: false, reason: "take-profit not on the winning side" };
  const depK = deposit * m.K;
  const lossAtStop = o.lots * diff * 10_000n + o.lots * o.stopPx * m.feeBps;
  if (o.lots * o.limitPx > m.maxLev * depK) return { ok: false, reason: "leverage above the market's cap" };
  if (lossAtStop > m.maxLossBps * depK) return { ok: false, reason: "stop too far for the deposit" };
  if (lossAtStop + o.lots * o.limitPx * m.gapBps > 10_000n * depK) return { ok: false, reason: "deposit can't cover a gap of G past the stop" };
  return { ok: true };
}

/** The smallest deposit (usd6) that makes an order valid. */
export function minDeposit(m: MarketParams, o: Order): bigint {
  const sgn = o.side === 1n ? 1n : -1n;
  const diff = sgn * (o.limitPx - o.stopPx);
  const lossAtStop = o.lots * diff * 10_000n + o.lots * o.stopPx * m.feeBps;
  return [
    ceilDiv(o.lots * o.limitPx, m.maxLev * m.K),
    ceilDiv(lossAtStop, m.maxLossBps * m.K),
    ceilDiv(lossAtStop + o.lots * o.limitPx * m.gapBps, 10_000n * m.K),
  ].reduce((a, b) => (a > b ? a : b));
}
