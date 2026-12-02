/**
 * The testnet deployment and the keeper, on Hardhat's chain: deployAll as a real deploy would run, the SDK's Trader,
 * and a Keeper fed by a fake price source and clock. Needs `npm run setup` first.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import hre from "hardhat";
import { deployAll } from "../src/deploy/deploy.ts";
import { Keeper, type Quote } from "../src/keeper/keeper.ts";
import { nodeTrader } from "../src/sdk/node.ts";
import type { Order } from "../src/sdk/notes.ts";

const usd = (x: number) => BigInt(Math.round(x * 1e6));
const MARKS = { BTC: usd(60_000), ETH: usd(1_650), SOL: usd(70), HYPE: usd(62) };

async function setup() {
  const { viem } = await hre.network.connect();
  const [admin, alice, bob] = await viem.getWalletClients();
  const pub = await viem.getPublicClient();
  const dep = await deployAll(admin as never, pub as never, MARKS);
  const quotes: Record<string, Quote> = {
    BTC: { markPx: 60_000, funding: 0 }, ETH: { markPx: 1_650, funding: 0 }, SOL: { markPx: 70, funding: 0 }, HYPE: { markPx: 62, funding: 0 },
  };
  let clock = Date.UTC(2026, 10, 28, 12, 0, 30);
  const keeper = new Keeper(admin as never, pub as never, dep, { prices: async () => quotes }, () => clock);
  const trader = async (w: typeof alice) => {
    const t = nodeTrader(w as never, pub as never, dep);
    await t.mintTestUsdc(usd(20_000));
    await t.deposit(usd(10_000));
    return t;
  };
  return { dep, keeper, quotes, alice: await trader(alice), bob: await trader(bob), advance: (h: number) => (clock += h * 3_600_000) };
}

const LONG: Order = { market: 0n, side: 1n, lots: 1664n, limitPx: usd(60_100), stopPx: usd(57_000), tpPx: usd(63_000) };

test("the keeper flushes an open, follows the price down and fires the stop", { timeout: 300_000 }, async () => {
  const { keeper, quotes, alice } = await setup();
  const pos = await alice.open(LONG);
  assert.equal(await alice.state(pos), 1, "pending until a batch goes");

  let r = await keeper.tick();
  assert.deepEqual(r.flushed, [0]);
  assert.equal(await alice.state(pos), 2, "open after the keeper's batch");

  quotes.BTC!.markPx = 58_000; // not yet
  r = await keeper.tick();
  assert.deepEqual(r.fired, []);
  assert.ok(r.fed.includes("BTC"));

  quotes.BTC!.markPx = 56_950;
  r = await keeper.tick();
  assert.equal(r.fired.length, 1);
  assert.equal(r.fired[0]!.byStop, true);
  assert.deepEqual(r.flushed, [], "a stop needs no batch: it closed when it fired, and the house sold it");
  assert.equal(await alice.claimable(pos), true);

  const c = await alice.claim(pos);
  assert.ok(c.loss > usd(500) && c.deficit === 0n);
  const out = await alice.withdrawAll();
  assert.ok(out > usd(9_400) && out < usd(9_500), `withdrew ${out}`);
});

test("funding accrues hourly from Hyperliquid's rate, and a long pays it at the close", { timeout: 300_000 }, async () => {
  const { keeper, quotes, bob, advance } = await setup();
  const pos = await bob.open({ ...LONG, tpPx: 0n });
  await keeper.tick();
  quotes.BTC!.funding = 0.0001; // 0.01% an hour: $6 per BTC per hour at $60k
  advance(10);
  await keeper.tick(); // the first tick seen after the hours passed accrues them... from its last tick
  await bob.close(pos, usd(59_000));
  await keeper.tick();
  const [, loss] = await bob.read<readonly [bigint, bigint, bigint]>("outcomeOf", [pos.commit]);
  // 0.1664 BTC x $60 of funding = $9.98, plus the $4.99 close fee, at an unchanged price.
  assert.ok(loss > usd(14.5) && loss < usd(15.5), `loss ${loss}`);
  await bob.claim(pos);
});
