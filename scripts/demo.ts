/**
 * A smoke test against a live deployment: mints test USDC, deposits, opens a small BTC long with a stop and a
 * take-profit 3% away, waits for the keeper to batch it, closes it, claims, and withdraws.
 *
 *   [TRADER_PK=0x..., else TESTNET_PK] [DEPLOYMENT=deployments/elysium-testnet.json] npm run demo
 *
 * Needs a keeper (and its relay) running against the same deployment. The trader key needs a little Elysium testnet
 * HYPE for its public steps (mint, approve, deposit).
 */
import { readFileSync } from "node:fs";
import { clients } from "../src/deploy/chain.ts";
import type { Deployment } from "../src/deploy/deploy.ts";
import { ARTIFACTS, artifact } from "../src/deploy/artifacts.ts";
import { nodeTrader } from "../src/sdk/node.ts";
import { relayClient } from "../src/sdk/relay-client.ts";

const dep: Deployment = JSON.parse(readFileSync(process.env.DEPLOYMENT ?? "deployments/elysium-testnet.json", "utf8"));
const { pub, wallet } = await clients("TRADER_PK");
// Private actions through the deployment's relay (RELAY_URL overrides), as the page sends them.
const relayUrl = process.env.RELAY_URL ?? dep.relay;
const t = nodeTrader(wallet, pub, dep, undefined, relayUrl ? relayClient(relayUrl) : undefined);
const usd = (x: number) => BigInt(Math.round(x * 1e6));
const fmt = (x: bigint) => `$${(Number(x) / 1e6).toFixed(2)}`;
const wait = async (what: string, ok: () => Promise<boolean>) => {
  for (let i = 0; i < 120; i++) {
    if (await ok()) return;
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`timed out waiting for ${what} (is a keeper running?)`);
};

const mark = (await pub.readContract({ address: dep.core, abi: artifact(ARTIFACTS.MockHyperCore).abi, functionName: "markPx", args: [0] })) as bigint;
console.log(`BTC at ${fmt(mark)} (Hyperliquid ${dep.hyperliquid ?? "testnet"})`);
await t.mintTestUsdc(usd(1_000));
await t.deposit(usd(1_000));
console.log(`deposited ${fmt(usd(1_000))} as a private margin note`);

const order = { market: 0n, side: 1n as const, lots: 100n, limitPx: (mark * 1001n) / 1000n, stopPx: (mark * 97n) / 100n, tpPx: (mark * 103n) / 100n };
const pos = await t.open(order);
console.log(`opened 0.01 BTC long: deposit ${fmt(pos.deposit)} (hidden on chain), stop ${fmt(order.stopPx)}, take-profit ${fmt(order.tpPx)}`);
await wait("the open's batch", async () => (await t.state(pos)) !== 1);
const p = await t.read<readonly unknown[]>("positions", [pos.commit]);
console.log(`filled at ${fmt(p[9] as bigint)}`);

if ((await t.state(pos)) === 2) {
  await t.close(pos, (mark * 95n) / 100n);
  console.log("asked to close");
}
await wait("the close", () => t.claimable(pos));
const c = await t.claim(pos);
console.log(`claimed: gain ${fmt(c.gain)}, loss ${fmt(c.loss)}; private balance ${fmt(t.balance())}`);
console.log(`withdrew ${fmt(await t.withdrawAll())}`);
