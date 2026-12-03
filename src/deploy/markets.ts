/**
 * The markets Cloaked Perps lists, with the parameters the simulations set (docs/SPEC.md, sections 5 and 6;
 * docs/SIM-GAPS.md). Prices in usd6; K lots per coin.
 */
export type HyperliquidNetwork = "mainnet" | "testnet";

export interface MarketConfig {
  id: number;
  coin: string; // Hyperliquid's name
  /** Hyperliquid's perp index, per network (they differ). */
  asset: Record<HyperliquidNetwork, number>;
  K: bigint;
  maxLev: number;
  maxLossBps: number;
  /** The gap allowance G, bps of the position's value: the open rule keeps this much of the deposit free past the stop,
   *  so a jump past the stop of up to G is paid from the trader's own deposit. A stop is a trigger: the trader pays any
   *  jump past it from their deposit; only a loss beyond the whole deposit is the backup fund's. */
  gapBps: number;
  feeBps: number;
  /** A book cell's width, about 0.25% of the price. */
  bucketWidth: bigint;
  /** A band of stops for the backup fund rule: about the worst 5-second move since 2023, a multiple of bucketWidth. */
  bandWidth: bigint;
  /** What the house can lose per dollar of stops in that band, when it takes them over at their price and sells into
   *  the move: the worst 5-second move since 2023, bps (less G, which is 0). */
  gapLossBps: number;
  /** Per position and per market, in lots: about $50k and $500k at launch (HYPE $20k and $200k). */
  maxPositionLots: bigint;
  maxOpenLots: bigint;
}

export const MARKETS: MarketConfig[] = [
  // BTC: worst 5 s since 2023 5.44% (Oct 10 2025)
  { id: 0, coin: "BTC", asset: { mainnet: 0, testnet: 3 }, K: 10_000n, maxLev: 10, maxLossBps: 8000, gapBps: 200, feeBps: 5, bucketWidth: 150_000_000n, bandWidth: 3_600_000_000n, gapLossBps: 350, maxPositionLots: 8_500n, maxOpenLots: 85_000n },
  // ETH: worst 5 s since 2023 11.47% (Oct 10 2025, a Binance spot spike)
  { id: 1, coin: "ETH", asset: { mainnet: 1, testnet: 4 }, K: 1_000n, maxLev: 10, maxLossBps: 8000, gapBps: 300, feeBps: 5, bucketWidth: 4_000_000n, bandWidth: 188_000_000n, gapLossBps: 850, maxPositionLots: 30_000n, maxOpenLots: 300_000n },
  // SOL: worst 5 s since 2023 5.25% (May 2021's 27% isn't in the window)
  { id: 2, coin: "SOL", asset: { mainnet: 5, testnet: 0 }, K: 100n, maxLev: 8, maxLossBps: 8000, gapBps: 300, feeBps: 5, bucketWidth: 200_000n, bandWidth: 4_000_000n, gapLossBps: 225, maxPositionLots: 71_000n, maxOpenLots: 710_000n },
  // HYPE: worst 5 s 20.34% (Oct 10 2025)
  { id: 3, coin: "HYPE", asset: { mainnet: 159, testnet: 135 }, K: 100n, maxLev: 5, maxLossBps: 8000, gapBps: 600, feeBps: 5, bucketWidth: 150_000n, bandWidth: 12_600_000n, gapLossBps: 1435, maxPositionLots: 32_000n, maxOpenLots: 320_000n },
];
