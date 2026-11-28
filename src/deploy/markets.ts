/**
 * The markets Cloaked Perps lists, with the parameters the simulations set (docs/SPEC.md, sections 5 and 6;
 * docs/SIM-GAPS.md). Prices in usd6; K lots per coin.
 */
export interface MarketConfig {
  id: number;
  coin: string; // Hyperliquid's name, for prices
  asset: number; // Hyperliquid's perp index
  K: bigint;
  maxLev: number;
  maxLossBps: number;
  gapBps: number;
  feeBps: number;
  /** A book cell's width, about 0.25% of the price. */
  bucketWidth: bigint;
  /** Per position and per market, in lots: about $50k and $500k at launch (HYPE $20k and $200k). */
  maxPositionLots: bigint;
  maxOpenLots: bigint;
}

export const MARKETS: MarketConfig[] = [
  { id: 0, coin: "BTC", asset: 0, K: 10_000n, maxLev: 10, maxLossBps: 8000, gapBps: 500, feeBps: 5, bucketWidth: 150_000_000n, maxPositionLots: 8_500n, maxOpenLots: 85_000n },
  { id: 1, coin: "ETH", asset: 1, K: 1_000n, maxLev: 10, maxLossBps: 8000, gapBps: 500, feeBps: 5, bucketWidth: 4_000_000n, maxPositionLots: 30_000n, maxOpenLots: 300_000n },
  { id: 2, coin: "SOL", asset: 5, K: 100n, maxLev: 8, maxLossBps: 8000, gapBps: 800, feeBps: 5, bucketWidth: 200_000n, maxPositionLots: 71_000n, maxOpenLots: 710_000n },
  { id: 3, coin: "HYPE", asset: 159, K: 100n, maxLev: 5, maxLossBps: 8000, gapBps: 800, feeBps: 5, bucketWidth: 150_000n, maxPositionLots: 32_000n, maxOpenLots: 320_000n },
];
