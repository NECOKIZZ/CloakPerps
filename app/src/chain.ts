/** Elysium testnet: reads, the browser wallet, and the deployment the app talks to. */
import { createPublicClient, createWalletClient, custom, defineChain, http, type PublicClient, type WalletClient } from "viem";
import type { Deployment } from "../../src/deploy/types";

export const RPC_URL = (import.meta.env.VITE_RPC_URL as string | undefined) ?? "https://testnet-rpc.elysium.kinetiq.xyz";
const CHAIN_ID = Number((import.meta.env.VITE_CHAIN_ID as string | undefined) ?? 99801);
export const CHAIN = defineChain({
  id: CHAIN_ID,
  name: "Elysium testnet",
  nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 },
  rpcUrls: { default: { http: [RPC_URL] } },
  blockExplorers: { default: { name: "Elysium explorer", url: "https://elysium.kinetiq.xyz/testnet-explorer" } },
  testnet: true,
});

export const publicClient = createPublicClient({
  chain: CHAIN,
  transport: http(RPC_URL, { batch: { batchSize: 40, wait: 25 }, retryCount: 6, retryDelay: 1500 }),
  pollingInterval: 2000,
}) as PublicClient;

type Eip1193 = { request(a: { method: string; params?: unknown[] }): Promise<unknown>; on?(e: string, f: (...a: unknown[]) => void): void };
const injected = () => (globalThis as unknown as { ethereum?: Eip1193 }).ethereum;

export async function connectWallet(): Promise<WalletClient> {
  const eth = injected();
  if (!eth) throw new Error("No browser wallet found. Open this page in a wallet's browser, or install one.");
  const [address] = (await eth.request({ method: "eth_requestAccounts" })) as `0x${string}`[];
  const hex = `0x${CHAIN.id.toString(16)}`;
  try {
    await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: hex }] });
  } catch {
    await eth.request({
      method: "wallet_addEthereumChain",
      params: [{ chainId: hex, chainName: "Elysium testnet", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: [RPC_URL], blockExplorerUrls: ["https://elysium.kinetiq.xyz/testnet-explorer"] }],
    });
  }
  return createWalletClient({ account: address, chain: CHAIN, transport: custom(eth) });
}

/** The testnet deployment, if there is one yet (app/public/deployment.json, from npm run app:assets). */
export async function loadDeployment(): Promise<Deployment | null> {
  try {
    const r = await fetch("/deployment.json", { cache: "no-store" });
    if (!r.ok) return null;
    return (await r.json()) as Deployment;
  } catch {
    return null;
  }
}
