/**
 * Runs the keeper and the relay against a deployment.
 *
 *   npm run keeper            (with TESTNET_PK in .env)
 *
 * The testnet wallet (TESTNET_PK, or KEEPER_PK) pays the keeper's gas on Elysium: feeds, fills, fires, flushes and
 * relayed actions. In keeper mode it also signs the pool's Hyperliquid orders, one of two ways:
 * - the pool's Hyperliquid account is the testnet wallet itself (the default deploy): it signs as the account;
 * - the account is the custody contract on HyperEVM (PoolCustody): the wallet is its approved trade-only agent.
 * HL_AGENT_PK, if set, signs Hyperliquid orders instead (a separate agent key).
 * DEPLOYMENT (deployments/elysium-testnet.json), INTERVAL_MS (3000), PORT or RELAY_PORT (8787; RELAY=off for none).
 */
import { readFileSync } from "node:fs";
import type { Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { clients, testnetKey } from "../src/deploy/chain.ts";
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
  const signer: Hex = (process.env.HL_AGENT_PK as Hex | undefined) || testnetKey("KEEPER_PK");
  if (!dep.hlAccount) throw new Error("the deployment has no hlAccount");
  const hl = new Hyperliquid(dep.hyperliquid, dep.hlAccount, signer);
  const signerAddr = privateKeyToAccount(signer).address.toLowerCase();
  if (signerAddr === dep.hlAccount.toLowerCase()) {
    log(`Hyperliquid ${dep.hyperliquid} account ${dep.hlAccount} is the testnet wallet: it signs its own orders`);
  } else {
    const approved = (await hl.info.extraAgents({ user: dep.hlAccount })).some((x) => x.address.toLowerCase() === signerAddr);
    if (!approved) throw new Error(`${signerAddr} isn't an approved agent on Hyperliquid ${dep.hyperliquid} for ${dep.hlAccount}: approve it first (PoolCustody: approveAgent)`);
    log(`Hyperliquid ${dep.hyperliquid} account ${dep.hlAccount}: agent ${signerAddr} approved`);
  }
  log(`Hyperliquid account worth $${(await hl.accountValue()).toFixed(2)}`);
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
