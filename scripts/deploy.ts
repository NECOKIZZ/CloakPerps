/**
 * Deploys Cloaked Perps v0 (paper Hyperliquid, test USDC, development keys) to Elysium testnet.
 *
 *   DEPLOYER_PK=0x... [KEEPER_ADDRESS=0x...] [RPC_URL=...] npm run deploy
 *
 * The deployer needs a little testnet HYPE (https://elysium.kinetiq.xyz/testnet-faucet). It becomes the pool's owner
 * and the mock's feeder; with KEEPER_ADDRESS set, the feeder role moves to the keeper. Writes deployments/<chain>.json.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { formatEther } from "viem";
import { clients } from "../src/deploy/chain.ts";
import { deployAll } from "../src/deploy/deploy.ts";
import { ARTIFACTS, artifact } from "../src/deploy/artifacts.ts";
import { MARKETS } from "../src/deploy/markets.ts";
import { HyperliquidPrices } from "../src/keeper/keeper.ts";

const { account, pub, wallet } = await clients("DEPLOYER_PK");
const chainId = await pub.getChainId();
if (chainId !== 99801 && !process.env.ALLOW_ANY_CHAIN) throw new Error(`chain ${chainId} is not Elysium testnet (99801)`);
console.log(`deployer ${account.address}, ${formatEther(await pub.getBalance({ address: account.address }))} HYPE`);

const quotes = await new HyperliquidPrices().prices();
const marks = Object.fromEntries(MARKETS.map((m) => [m.coin, BigInt(Math.round(quotes[m.coin]!.markPx * 1e6))]));
console.log("starting prices from Hyperliquid:", Object.fromEntries(MARKETS.map((m) => [m.coin, quotes[m.coin]!.markPx])));

const dep = await deployAll(wallet, pub, marks);
const keeper = process.env.KEEPER_ADDRESS;
if (keeper) {
  const hash = await wallet.writeContract({ address: dep.core, abi: artifact(ARTIFACTS.MockHyperCore).abi, functionName: "setFeeder", args: [keeper] });
  await pub.waitForTransactionReceipt({ hash });
  console.log(`feeder: ${keeper}`);
}
const dir = join(import.meta.dirname, "..", "deployments");
mkdirSync(dir, { recursive: true });
const file = join(dir, chainId === 99801 ? "elysium-testnet.json" : `chain-${chainId}.json`);
writeFileSync(file, JSON.stringify(dep, null, 2) + "\n");
console.log(`pool ${dep.pool}\nwrote ${file}`);
