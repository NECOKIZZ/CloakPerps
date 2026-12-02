import { existsSync } from "node:fs";
import { join } from "node:path";
import { createPublicClient, createWalletClient, defineChain, http, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

// A git-ignored .env at the repo root, if there is one (variables already set win).
const ENV = join(import.meta.dirname, "..", "..", ".env");
if (existsSync(ENV)) process.loadEnvFile(ENV);

/**
 * The one testnet wallet. Cloak uses a single designated testnet wallet for everything: it deploys, runs the keeper
 * (gas, relay), owns the contracts, and trades the pool's Hyperliquid testnet account. `TESTNET_PK` holds its key;
 * a role's own variable (DEPLOYER_PK, KEEPER_PK, ...) overrides it if ever set.
 */
export function testnetKey(roleVar?: string): Hex {
  const key = (roleVar && process.env[roleVar]) || process.env.TESTNET_PK;
  if (!key || !/^0x[0-9a-fA-F]{64}$/.test(key)) {
    throw new Error(`set TESTNET_PK (the testnet wallet's key, in .env)${roleVar ? ` or ${roleVar}` : ""}: a 0x-prefixed private key, testnet only`);
  }
  return key as Hex;
}

export const elysiumTestnet = defineChain({
  id: 99801,
  name: "Elysium testnet",
  nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 },
  rpcUrls: { default: { http: ["https://testnet-rpc.elysium.kinetiq.xyz"] } },
  blockExplorers: { default: { name: "Elysium explorer", url: "https://elysium.kinetiq.xyz/testnet-explorer" } },
  testnet: true,
});

export const hyperEvmTestnet = defineChain({
  id: 998,
  name: "HyperEVM testnet",
  nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 },
  rpcUrls: { default: { http: ["https://rpc.hyperliquid-testnet.xyz/evm"] } },
  testnet: true,
});

/**
 * Clients for the chain at `url` (RPC_URL, else Elysium testnet), signing with the testnet wallet (`keyVar` if set,
 * else TESTNET_PK). The chain is read from the RPC itself, so a local node works too.
 */
export async function clients(keyVar: string, url = process.env.RPC_URL ?? elysiumTestnet.rpcUrls.default.http[0]!) {
  const key = testnetKey(keyVar);
  const transport = http(url);
  const id = await createPublicClient({ transport }).getChainId();
  const chain = id === elysiumTestnet.id ? elysiumTestnet : id === hyperEvmTestnet.id ? hyperEvmTestnet
    : defineChain({ id, name: `chain ${id}`, nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [url] } } });
  const account = privateKeyToAccount(key);
  return {
    account,
    pub: createPublicClient({ chain, transport }),
    wallet: createWalletClient({ chain, transport, account }),
  };
}
