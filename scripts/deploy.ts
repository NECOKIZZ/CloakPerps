/**
 * Deploys Cloaked Perps to Elysium testnet.
 *
 *   RELAY_URL=https://<keeper host> npm run deploy            (with TESTNET_PK in .env)
 *
 * Everything is the one testnet wallet by default: it deploys, owns the pool, is the keeper, and its own Hyperliquid
 * testnet account is the pool's account. KEEPER_ADDRESS and HL_ACCOUNT override the last two (HL_ACCOUNT: the
 * PoolCustody contract on HyperEVM, once it's deployed).
 *
 * Keeper mode on Hyperliquid testnet: the pool trades HL_ACCOUNT through KeeperCore, and the keeper feeds prices and
 * places orders. CORE=paper deploys the mock instead
 * (prices copied from Hyperliquid, no real orders). HL=mainnet reads Hyperliquid mainnet instead of testnet.
 *
 * The deployer needs a little Elysium testnet HYPE (https://elysium.kinetiq.xyz/testnet-faucet). It becomes the pool's
 * owner, and $100,000 of test USDC seeds the backup fund (FUND_SEED, in USD, to change it). Writes
 * deployments/elysium-testnet.json.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { formatEther, isAddress, type Address } from "viem";
import { clients } from "../src/deploy/chain.ts";
import { deployAll } from "../src/deploy/deploy.ts";
import { ARTIFACTS, artifact } from "../src/deploy/artifacts.ts";
import { MARKETS, type HyperliquidNetwork } from "../src/deploy/markets.ts";
import { Hyperliquid } from "../src/keeper/hyperliquid.ts";

const coreKind = (process.env.CORE ?? "keeper") as "keeper" | "paper";
const network = (process.env.HL ?? "testnet") as HyperliquidNetwork;
const { account, pub, wallet } = await clients("DEPLOYER_PK");
const chainId = await pub.getChainId();
if (chainId !== 99801 && !process.env.ALLOW_ANY_CHAIN) throw new Error(`chain ${chainId} is not Elysium testnet (99801)`);
const keeper = (process.env.KEEPER_ADDRESS ?? account.address) as Address;
const hlAccount = (process.env.HL_ACCOUNT ?? (coreKind === "keeper" ? account.address : undefined)) as Address | undefined;
if (!isAddress(keeper)) throw new Error("KEEPER_ADDRESS isn't an address");
if (coreKind === "keeper" && (!hlAccount || !isAddress(hlAccount))) throw new Error("set HL_ACCOUNT: the pool's Hyperliquid account (keeper mode)");
console.log(`deployer ${account.address}, ${formatEther(await pub.getBalance({ address: account.address }))} HYPE`);
console.log(`mode: ${coreKind}, Hyperliquid ${network}; keeper ${keeper}${hlAccount ? `; Hyperliquid account ${hlAccount}` : ""}`);

const quotes = await new Hyperliquid(network).prices();
const marks = Object.fromEntries(MARKETS.map((m) => [m.coin, BigInt(Math.round(quotes[m.coin]!.markPx * 1e6))]));
console.log(`starting prices from Hyperliquid ${network}:`, Object.fromEntries(MARKETS.map((m) => [m.coin, quotes[m.coin]!.markPx])));

const dep = await deployAll(wallet, pub, marks, {
  coreKind, hyperliquid: network, keeper, hlAccount, relay: process.env.RELAY_URL,
  fundSeed: process.env.FUND_SEED ? BigInt(Math.round(Number(process.env.FUND_SEED) * 1e6)) : undefined,
});
if (coreKind === "paper" && keeper.toLowerCase() !== account.address.toLowerCase()) {
  const hash = await wallet.writeContract({ address: dep.core, abi: artifact(ARTIFACTS.MockHyperCore).abi, functionName: "setFeeder", args: [keeper] });
  await pub.waitForTransactionReceipt({ hash });
}
const dir = join(import.meta.dirname, "..", "deployments");
mkdirSync(dir, { recursive: true });
const file = join(dir, chainId === 99801 ? "elysium-testnet.json" : `chain-${chainId}.json`);
writeFileSync(file, JSON.stringify(dep, null, 2) + "\n");
console.log(`pool ${dep.pool}\nwrote ${file}`);
