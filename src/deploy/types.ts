import type { Address } from "viem";
import type { HyperliquidNetwork } from "./markets.ts";

/** What a deploy writes to deployments/<chain>.json, and what the keeper, the scripts and the app read. */
export interface Deployment {
  chainId: number;
  deployedAt: string;
  block: string;
  poseidonT3: Address;
  poseidonT5: Address;
  usdc: Address;
  /** paper: MockHyperCore, fed Hyperliquid's prices. keeper: KeeperCore, the keeper trading a Hyperliquid account. */
  coreKind: "paper" | "keeper" | "elysium";
  /** elysium mode: the read precompile and ElysiumCoreWriter the adapter talks to (a MockElysium in local tests). */
  elysium?: { reader: Address; writer: Address; mock: boolean };
  core: Address;
  /** Which Hyperliquid the pool trades on and reads prices from. */
  hyperliquid: HyperliquidNetwork;
  /** The pool's own Hyperliquid account (keeper mode). */
  hlAccount?: Address;
  /** Where private actions are relayed, so a trader's wallet never sends them. */
  relay?: string;
  verifiers: { open: Address; own: Address; claim: Address; spend: Address };
  pool: Address;
  /** The batch half of the pool (PerpsBatches), which the pool runs by delegatecall. */
  batches?: Address;
  markets: { id: number; coin: string; asset: number }[];
  note: string;
}
