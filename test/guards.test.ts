/**
 * The guards and the testnet machinery, on Hardhat's chain with real proofs: partial fills, the float rule, the
 * backup fund rule, and keeper mode (KeeperCore, a stand-in Hyperliquid account, the relay). Needs the keys in keys/.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import hre from "hardhat";
import type { Address, Hex } from "viem";
import { deployAll, type DeployOptions } from "../src/deploy/deploy.ts";
import { ARTIFACTS, artifact } from "../src/deploy/artifacts.ts";
import { nodeTrader } from "../src/sdk/node.ts";
import { STATE } from "../src/sdk/trader.ts";
import { Keeper, type TradingVenue } from "../src/keeper/keeper.ts";
import { relayClient, startRelay } from "../src/keeper/relay.ts";
import type { Order } from "../src/sdk/notes.ts";

const usd = (x: number) => BigInt(Math.round(x * 1e6));
const POOL = artifact(ARTIFACTS.CloakPerps).abi;
const CORE = artifact(ARTIFACTS.MockHyperCore).abi;
const MARKS = { BTC: usd(60_000), ETH: usd(1_650), SOL: usd(70), HYPE: usd(62) };
const long = (lots: bigint): Order => ({ market: 0n, side: 1n, lots, limitPx: usd(60_100), stopPx: usd(57_000), tpPx: 0n });

async function setup(opts: DeployOptions = {}) {
  const { viem } = await hre.network.connect();
  const [admin, alice, bob, carol] = await viem.getWalletClients();
  const pub = await viem.getPublicClient();
  const dep = await deployAll(admin as never, pub as never, MARKS, opts);
  const as = async (address: Address, abi: typeof POOL, functionName: string, args: unknown[]) => {
    const hash = await admin!.writeContract({ address, abi, functionName, args } as never);
    return pub.waitForTransactionReceipt({ hash });
  };
  const read = <T>(address: Address, abi: typeof POOL, functionName: string, args: unknown[] = []) =>
    pub.readContract({ address, abi, functionName, args } as never) as Promise<T>;
  const trader = async (w: typeof alice, relay?: (d: Hex) => Promise<Hex>) => {
    const t = nodeTrader(w as never, pub as never, dep, undefined, relay);
    await t.mintTestUsdc(usd(20_000));
    await t.deposit(usd(10_000));
    return t;
  };
  return { dep, pub, admin: admin!, alice: alice!, bob: bob!, carol: carol!, as, read, trader };
}

test("a partial fill: whole orders in turn, the rest refunded, the sliver the house's and sold back", { timeout: 300_000 }, async () => {
  const env = await setup();
  const [a, b, c] = await Promise.all([env.trader(env.alice), env.trader(env.bob), env.trader(env.carol)]);
  const pa = await a.open(long(1000n));
  const pb = await b.open(long(1000n));
  const pc = await c.open(long(1000n));

  // Hyperliquid fills 60% of the 3000 lots sent: 1800.
  await env.as(env.dep.core, CORE, "setFillShare", [6000]);
  await env.as(env.dep.pool, POOL, "flush", [0]);
  assert.equal(await a.state(pa), STATE.OPEN, "the first order fits whole");
  assert.equal(await b.state(pb), STATE.CANCELLED, "the next doesn't: cancelled");
  assert.equal(await c.state(pc), STATE.CANCELLED);
  const m = await env.read<readonly unknown[]>(env.dep.pool, POOL, "markets", [0]);
  assert.equal(m[18], 1000n, "the book holds 1000 lots");
  // The house took the other 800 filled and sold them straight back, each answer 60% of what it sent, down to one lot.
  assert.equal(m[20], 1n, "the house holds what's left");
  assert.equal((await env.read<readonly bigint[]>(env.dep.core, CORE, "assets", [0]))[3], 1001n, "Hyperliquid = book + house");

  // The cancelled get everything back, fee included.
  await b.claim(pb);
  assert.equal(b.balance(), usd(10_000));

  // An answer that fills nothing stops the chain; anyone (the keeper each tick) sends it again.
  await env.as(env.dep.core, CORE, "setFillShare", [10_000]);
  const pending = await env.read<readonly [bigint, bigint, bigint, boolean]>(env.dep.pool, POOL, "pending", [0]);
  assert.equal(pending[2], 1n, "the house's lot waits for an order");
  await env.as(env.dep.pool, POOL, "unwindHouse", [0]);
  assert.equal((await env.read<readonly unknown[]>(env.dep.pool, POOL, "markets", [0]))[20], 0n);
  assert.equal((await env.read<readonly bigint[]>(env.dep.core, CORE, "assets", [0]))[3], 1000n, "Hyperliquid matches the book again");
});

test("the float rule: no open the pool's Hyperliquid account couldn't margin", { timeout: 300_000 }, async () => {
  const env = await setup();
  const a = await env.trader(env.alice);
  await env.as(env.dep.core, CORE, "setAccountValue", [usd(1_500)]); // 20% of $10k is $2,000
  await assert.rejects(a.open(long(1664n)), /FloatShort/);
  await env.as(env.dep.core, CORE, "setAccountValue", [usd(2_100)]);
  await a.open(long(1664n));
  const [, need, value] = await env.read<readonly [bigint, bigint, bigint]>(env.dep.pool, POOL, "health");
  assert.ok(need > usd(1_990) && need <= value, `float needed ${need}`);

  // The float falls short (a loss on Hyperliquid): another long is refused, but a short, which lowers the net the
  // account must margin, still goes through at once.
  await env.as(env.dep.core, CORE, "setAccountValue", [usd(1_000)]);
  const b = await env.trader(env.bob);
  await assert.rejects(b.open(long(100n)), /FloatShort/);
  await b.open({ market: 0n, side: 0n, lots: 500n, limitPx: usd(59_900), stopPx: usd(63_000), tpPx: 0n });
  const [, need2] = await env.read<readonly [bigint, bigint, bigint]>(env.dep.pool, POOL, "health");
  assert.ok(need2 < need, `the short lowered what the account must hold: ${need} → ${need2}`);
});

test("the backup fund rule: no open a gap through its stop band could make the fund pay more than it has", { timeout: 300_000 }, async () => {
  const env = await setup({ fundSeed: 0n });
  const a = await env.trader(env.alice);
  // The house takes every stop at its price: ETH can move 11.5% in its worst 5 seconds, and an empty fund can't cover
  // the house selling into that.
  await assert.rejects(a.open({ market: 1n, side: 1n, lots: 1000n, limitPx: usd(1_652), stopPx: usd(1_560), tpPx: 0n }), /FundShort/);
  await assert.rejects(a.open({ market: 2n, side: 1n, lots: 1000n, limitPx: usd(70.1), stopPx: usd(66), tpPx: 0n }), /FundShort/);
  // With $2,000 in the fund, an ETH position of $1,650 opens (11.5% of it is $190).
  await a.mintTestUsdc(usd(2_000));
  await env.as(env.dep.usdc, artifact(ARTIFACTS.TestUSDC).abi, "mint", [env.admin.account.address, usd(2_000)]);
  await env.as(env.dep.usdc, artifact(ARTIFACTS.TestUSDC).abi, "approve", [env.dep.pool, usd(2_000)]);
  await env.as(env.dep.pool, POOL, "donate", [usd(2_000)]);
  await a.open({ market: 1n, side: 1n, lots: 1000n, limitPx: usd(1_652), stopPx: usd(1_560), tpPx: 0n });
});

test("keeper mode: the pool trades a Hyperliquid account through KeeperCore, and the relay keeps wallets off chain", { timeout: 300_000 }, async () => {
  const env = await setup({ coreKind: "keeper", hyperliquid: "testnet" });
  // A stand-in for the pool's Hyperliquid testnet account: fills at the mark, keeps a position, worth $1M.
  let mark = 60_000;
  const placed: { isBuy: boolean; coins: number; cloid: Hex }[] = [];
  const venue: TradingVenue = {
    account: "0x000000000000000000000000000000000000dEaD",
    prices: async () => ({ BTC: { markPx: mark, funding: 0 }, ETH: { markPx: 1_650, funding: 0 }, SOL: { markPx: 70, funding: 0 }, HYPE: { markPx: 62, funding: 0 } }),
    accountValue: async () => 1_000_000,
    place: async (o) => {
      placed.push(o);
      return { size: o.coins, px: mark };
    },
    fillOf: async () => null,
  };
  const keeper = new Keeper(env.admin as never, env.pub as never, env.dep, venue);
  const relay = startRelay(env.admin as never, env.pub as never, env.dep, 18_787);
  try {
    const send = relayClient("http://127.0.0.1:18787");
    const a = await env.trader(env.alice, send);
    await keeper.tick(); // a first feed: the pool has marks and a float

    const pos = await a.open(long(1664n));
    const opened = await env.pub.getContractEvents({ address: env.dep.pool, abi: POOL, eventName: "OpenRequested" } as never);
    const tx = await env.pub.getTransaction({ hash: (opened.at(-1) as unknown as { transactionHash: Hex }).transactionHash });
    assert.equal(tx.from.toLowerCase(), env.admin.account.address.toLowerCase(), "the relayer sent the open");
    assert.notEqual(tx.from.toLowerCase(), env.alice.account.address.toLowerCase(), "never the trader's wallet");

    const r = await keeper.tick();
    assert.deepEqual(r.flushed, [0]);
    assert.equal(r.orders.length, 1, "the batch's order placed on Hyperliquid and reported");
    assert.equal(placed[0]!.isBuy, true);
    assert.ok(Math.abs(placed[0]!.coins - 0.1664) < 1e-9);
    assert.equal(await a.state(pos), STATE.OPEN);

    mark = 56_900;
    const r2 = await keeper.tick();
    assert.equal(r2.fired.length, 1, "the stop fired");
    assert.equal(placed.at(-1)!.isBuy, false, "and the forced close went to Hyperliquid as a sell");
    const c = await a.claim(pos);
    assert.ok(c.loss > usd(500) && c.deficit === 0n);
    const out = await a.withdrawAll();
    assert.ok(out > usd(9_400));

    // A relay only takes the pool's private actions.
    const bad = await fetch("http://127.0.0.1:18787/relay", { method: "POST", body: JSON.stringify({ data: "0x8da5cb5b" }) });
    assert.equal(bad.status, 400);
  } finally {
    relay.close();
  }
});
