import { createPublicClient, createWalletClient, defineChain, http, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

export const elysiumTestnet = defineChain({
  id: 99801,
  name: "Elysium testnet",
  nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 },
  rpcUrls: { default: { http: ["https://testnet-rpc.elysium.kinetiq.xyz"] } },
  blockExplorers: { default: { name: "Elysium explorer", url: "https://elysium.kinetiq.xyz/testnet-explorer" } },
  testnet: true,
});

/**
 * Clients for the chain at RPC_URL (Elysium testnet by default), signing with the key in `keyVar`. The chain is read
 * from the RPC itself, so a local node works too.
 */
export async function clients(keyVar: string) {
  const key = process.env[keyVar];
  if (!key || !/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error(`set ${keyVar} to a 0x-prefixed private key (testnet only)`);
  const url = process.env.RPC_URL ?? elysiumTestnet.rpcUrls.default.http[0]!;
  const transport = http(url);
  const id = await createPublicClient({ transport }).getChainId();
  const chain = id === elysiumTestnet.id ? elysiumTestnet
    : defineChain({ id, name: `chain ${id}`, nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [url] } } });
  const account = privateKeyToAccount(key as Hex);
  return {
    account,
    pub: createPublicClient({ chain, transport }),
    wallet: createWalletClient({ chain, transport, account }),
  };
}
