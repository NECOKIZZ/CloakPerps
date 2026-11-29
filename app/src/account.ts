/**
 * The private account, Cloak style: one signature on this device gives the secret behind every note. It never leaves
 * the page; notes come back from the chain's memos on any device that signs again.
 */
import { keccak256, type Abi, type WalletClient } from "viem";
import { FIELD } from "../../src/sdk/notes";
import { proverAt } from "../../src/sdk/prove";
import { Trader } from "../../src/sdk/trader";
import { relayClient } from "../../src/sdk/relay-client";
import type { Deployment } from "../../src/deploy/types";
import { publicClient } from "./chain";
import pool from "../../artifacts/contracts/CloakPerps.sol/CloakPerps.json";
import usdc from "../../artifacts/contracts/test/TestUSDC.sol/TestUSDC.json";
import core from "../../artifacts/contracts/test/MockHyperCore.sol/MockHyperCore.json";

export const ABIS = { pool: pool.abi as Abi, usdc: usdc.abi as Abi, core: core.abi as Abi };

export const KEY_MESSAGE = [
  "Cloaked Perps: open my private account.",
  "",
  "This signature creates the keys to your private balance and positions on this device. It costs nothing and sends nothing.",
  "",
  "Sign it only on the Cloaked Perps page: whoever has this signature can see and spend your private balance.",
].join("\n");

export async function openAccount(wallet: WalletClient, dep: Deployment): Promise<Trader> {
  const sig = await wallet.signMessage({ account: wallet.account!, message: KEY_MESSAGE });
  const secret = BigInt(keccak256(sig)) % FIELD;
  const relayUrl = (import.meta.env.VITE_RELAY_URL as string | undefined) ?? dep.relay;
  // Private actions go through the relay, so this wallet never sends them; without one (local tests) it does.
  const relay = relayUrl ? relayClient(relayUrl) : undefined;
  return new Trader(wallet, publicClient, dep, { abis: { pool: ABIS.pool, usdc: ABIS.usdc }, prove: proverAt("/circuits"), relay }, secret);
}
