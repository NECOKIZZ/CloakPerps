/**
 * Runs the keeper and the relay against a deployment.
 *
 *   KEEPER_PK=0x... HL_AGENT_PK=0x... npm run keeper
 *
 * KEEPER_PK: the keeper's Elysium testnet key (it pays gas: feeds, fills, fires, flushes, relayed actions).
 * HL_AGENT_PK: keeper mode only. The trade-only agent ("API wallet") key that the pool's Hyperliquid account approved
 *   (on Hyperliquid testnet: app.hyperliquid-testnet.xyz, More, API). It can place orders for the account; it can't
 *   withdraw. Never the account's own key.
 * DEPLOYMENT (deployments/elysium-testnet.json), INTERVAL_MS (3000), PORT or RELAY_PORT (8787; RELAY=off for none).
 */
import { readFileSync } from "node:fs";
import type { Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { clients } from "../src/deploy/chain.ts";
import type { Deployment } from "../src/deploy/types.ts";
import { MARKETS } from "../src/deploy/markets.ts";
import { Hyperliquid } from "../src/keeper/hyperliquid.ts";
import { HyperliquidPrices, Keeper } from "../src/keeper/keeper.ts";
import { startRelay } from "../src/keeper/relay.ts";

const dep: Deployment = JSON.parse(readFileSync(process.env.DEPLOYMENT ?? "deployments/elysium-testnet.json", "utf8"));
const { account, pub, wallet } = await clients("KEEPER_PK");
const log = (...a: unknown[]) => console.log(new Date().toISOString(), ...a);

let source;
if (dep.coreKind === "keeper") {
  const agent = process.env.HL_AGENT_PK as Hex | undefined;
  if (!agent || !/^0x[0-9a-fA-F]{64}$/.test(agent)) throw new Error("set HL_AGENT_PK: the Hyperliquid agent key the pool's account approved");
  if (!dep.hlAccount) throw new Error("the deployment has no hlAccount");
  const hl = new Hyperliquid(dep.hyperliquid, dep.hlAccount, agent);
  const agentAddr = privateKeyToAccount(agent).address.toLowerCase();
  const approved = (await hl.info.extraAgents({ user: dep.hlAccount })).some((x) => x.address.toLowerCase() === agentAddr);
  if (!approved) throw new Error(`the agent ${agentAddr} isn't approved on Hyperliquid ${dep.hyperliquid} for ${dep.hlAccount}: approve it in the app's API page first`);
  log(`Hyperliquid ${dep.hyperliquid} account ${dep.hlAccount}: worth $${(await hl.accountValue()).toFixed(2)}; agent ${agentAddr} approved`);
  for (const m of MARKETS) {
    await hl.setLeverage(m.asset[dep.hyperliquid], 10).catch((e) => log(`leverage ${m.coin}:`, (e as Error).message.split("\n")[0]));
  }
  source = hl;
} else {
  source = new HyperliquidPrices(dep.hyperliquid);
}

const keeper = new Keeper(wallet, pub, dep, source);
if (process.env.RELAY !== "off") {
  const port = Number(process.env.PORT ?? process.env.RELAY_PORT ?? 8787);
  startRelay(wallet, pub, dep, port);
  log(`relay listening on ${port}`);
}
log(`keeper ${account.address} on pool ${dep.pool} (${dep.coreKind} mode, Hyperliquid ${dep.hyperliquid})`);

const interval = Number(process.env.INTERVAL_MS ?? 3000);
for (;;) {
  const t = Date.now();
  try {
    const r = await keeper.tick();
    if (r.orders.length || r.fired.length || r.flushed.length) log(JSON.stringify({ orders: r.orders, fired: r.fired, flushed: r.flushed }));
  } catch (e) {
    log("tick failed:", (e as Error).message.split("\n")[0]);
  }
  await new Promise((r) => setTimeout(r, Math.max(0, interval - (Date.now() - t))));
}
