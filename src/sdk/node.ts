/** The trader client in Node: ABIs from Hardhat's artifacts, proofs from build/circuits. */
import type { Hex, PublicClient, WalletClient } from "viem";
import { ARTIFACTS, artifact } from "../deploy/artifacts.ts";
import type { Deployment } from "../deploy/deploy.ts";
import { prove } from "./prove-node.ts";
import { Trader } from "./trader.ts";

export function nodeTrader(wallet: WalletClient, pub: PublicClient, dep: Deployment, secret?: bigint, relay?: (data: Hex) => Promise<Hex>): Trader {
  return new Trader(wallet, pub, dep, {
    abis: { pool: artifact(ARTIFACTS.CloakPerps).abi, usdc: artifact(ARTIFACTS.TestUSDC).abi },
    prove,
    relay,
  }, secret);
}
