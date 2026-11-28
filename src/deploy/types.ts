import type { Address } from "viem";

/** What a deploy writes to deployments/<chain>.json, and what the keeper, the scripts and the app read. */
export interface Deployment {
  chainId: number;
  deployedAt: string;
  block: string;
  poseidonT3: Address;
  poseidonT5: Address;
  usdc: Address;
  core: Address;
  verifiers: { open: Address; own: Address; claim: Address; spend: Address };
  pool: Address;
  markets: { id: number; coin: string; asset: number }[];
  note: string;
}
