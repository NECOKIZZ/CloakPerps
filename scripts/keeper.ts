/**
 * Runs the keeper against a deployment: feeds paper Hyperliquid, fires cells, flushes batches.
 *
 *   KEEPER_PK=0x... [DEPLOYMENT=deployments/elysium-testnet.json] [INTERVAL_MS=5000] npm run keeper
 *
 * The key needs testnet HYPE for gas, and must be the mock's feeder to feed prices (else it only fires and flushes).
 */
import { readFileSync } from "node:fs";
import { clients } from "../src/deploy/chain.ts";
import type { Deployment } from "../src/deploy/deploy.ts";
import { ARTIFACTS, artifact } from "../src/deploy/artifacts.ts";
import { HyperliquidPrices, Keeper } from "../src/keeper/keeper.ts";

const dep: Deployment = JSON.parse(readFileSync(process.env.DEPLOYMENT ?? "deployments/elysium-testnet.json", "utf8"));
const { account, pub, wallet } = await clients("KEEPER_PK");
const feeder = await pub.readContract({ address: dep.core, abi: artifact(ARTIFACTS.MockHyperCore).abi, functionName: "feeder" });
const feeds = (feeder as string).toLowerCase() === account.address.toLowerCase();
console.log(`keeper ${account.address} on pool ${dep.pool}; ${feeds ? "feeding Hyperliquid prices" : "not the feeder: firing and flushing only"}`);

const keeper = new Keeper(wallet, pub, dep, feeds ? new HyperliquidPrices() : null);
const interval = Number(process.env.INTERVAL_MS ?? 5000);
for (;;) {
  const t = Date.now();
  try {
    const r = await keeper.tick();
    if (r.fired.length || r.flushed.length) console.log(new Date().toISOString(), JSON.stringify({ fired: r.fired, flushed: r.flushed, fed: r.fed }));
  } catch (e) {
    console.error(new Date().toISOString(), "tick failed:", (e as Error).message.split("\n")[0]);
  }
  await new Promise((r) => setTimeout(r, Math.max(0, interval - (Date.now() - t))));
}
