/**
 * The pool under attack and under stress, on Hardhat's chain with real proofs (docs/SECURITY.md). Every test checks the
 * first rule: one trader's position or loss never reaches another trader's money. Needs the keys in keys/.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import hre from "hardhat";
import { parseEventLogs, type Address, type Hex } from "viem";
import { deployAll, type DeployOptions } from "../src/deploy/deploy.ts";
import { ARTIFACTS, artifact } from "../src/deploy/artifacts.ts";
import { nodeTrader } from "../src/sdk/node.ts";
import { STATE } from "../src/sdk/trader.ts";
import type { Order } from "../src/sdk/notes.ts";

const usd = (x: number) => BigInt(Math.round(x * 1e6));
const POOL = artifact(ARTIFACTS.CloakPerps).abi;
const BATCHES = artifact(ARTIFACTS.PerpsBatches).abi;
const CORE = artifact(ARTIFACTS.MockHyperCore).abi;
const MARKS = { BTC: usd(60_000), ETH: usd(1_650), SOL: usd(70), HYPE: usd(62) };
const long = (lots: bigint, stop = 57_000): Order => ({ market: 0n, side: 1n, lots, limitPx: usd(60_100), stopPx: usd(stop), tpPx: 0n });
const short = (lots: bigint, limit = 59_900, stop = 63_000): Order => ({ market: 0n, side: 0n, lots, limitPx: usd(limit), stopPx: usd(stop), tpPx: 0n });
type Ev = { eventName: string; args: Record<string, unknown> };

async function setup(opts: DeployOptions = {}) {
  const conn = await hre.network.connect();
  const { viem } = conn;
  const [admin, alice, bob, carol] = await viem.getWalletClients();
  const pub = await viem.getPublicClient();
  const dep = await deployAll(admin as never, pub as never, MARKS, opts);
  const as = async (address: Address, abi: readonly unknown[], functionName: string, args: unknown[] = [], by = admin!) => {
    const hash = await by.writeContract({ address, abi, functionName, args } as never);
    const r = await pub.waitForTransactionReceipt({ hash });
    return { r, ev: parseEventLogs({ abi: POOL, logs: r.logs }) as unknown as Ev[] };
  };
  const read = <T>(address: Address, abi: readonly unknown[], functionName: string, args: unknown[] = []) =>
    pub.readContract({ address, abi, functionName, args } as never) as Promise<T>;
  const trader = async (w: typeof alice, fund = usd(10_000)) => {
    const t = nodeTrader(w as never, pub as never, dep);
    await t.mintTestUsdc(fund);
    await t.deposit(fund);
    return t;
  };
  const flush = async (by = admin!) => (await as(dep.pool, POOL, "flush", [0], by)).ev;
  const mark = (px: number) => as(dep.core, CORE, "setMark", [0, usd(px)]);
  const cellOf = async (commit: bigint) => (await read<readonly unknown[]>(dep.pool, POOL, "positions", [commit]))[14] as Hex;
  const market = async () => read<readonly unknown[]>(dep.pool, POOL, "markets", [0]);
  /** The pool's Hyperliquid account must always hold the book plus the house's stray. */
  const matched = async () => {
    const m = await market();
    const hl = (await read<readonly bigint[]>(dep.core, CORE, "assets", [0]))[3]!;
    assert.equal(hl, BigInt(m[18] as bigint) + BigInt(m[20] as bigint), "Hyperliquid account = book + house stray");
  };
  const time = async (s: number) => {
    await conn.provider.request({ method: "evm_increaseTime", params: [s] });
    await conn.provider.request({ method: "evm_mine", params: [] });
  };
  return { dep, pub, admin: admin!, alice: alice!, bob: bob!, carol: carol!, as, read, trader, flush, mark, cellOf, market, matched, time };
}

test("a close request, public on chain, can't be sent again by anyone", { timeout: 300_000 }, async () => {
  const env = await setup();
  const alice = await env.trader(env.alice);
  const p = await alice.open(long(1664n));
  await env.flush();
  assert.equal(await alice.state(p), STATE.OPEN);

  // Alice asks to close at $70,000 or better: the mark is $60,000, so the batch takes it back and she stays open.
  await alice.close(p, usd(70_000));
  const [req] = await env.pub.getContractEvents({ address: env.dep.pool, abi: POOL, eventName: "CloseRequested" } as never) as unknown as { transactionHash: Hex }[];
  const input = (await env.pub.getTransaction({ hash: req!.transactionHash })).input;
  await env.flush();
  assert.equal(await alice.state(p), STATE.OPEN, "reopened: the limit wasn't reached");

  // Weeks later the price is $70,000. Bob resends Alice's old request, to close her at a time she didn't choose.
  await env.mark(70_000);
  await assert.rejects(env.bob.sendTransaction({ to: env.dep.pool, data: input }), /BadProof|reverted/);
  assert.equal(await alice.state(p), STATE.OPEN, "only Alice decides when she closes");

  // Alice herself can still close, with a new request.
  await alice.close(p, usd(69_000));
  await env.flush();
  assert.equal(await alice.state(p), STATE.CLOSED);
  await env.matched();
});

test("an unanswered batch expires, and a late fill is the house's, never a trader's", { timeout: 300_000 }, async () => {
  const env = await setup();
  const alice = await env.trader(env.alice);
  await env.as(env.dep.core, CORE, "setDeferred", [true]); // Hyperliquid's answer doesn't come back
  const p = await alice.open(long(1664n));
  await env.flush();
  const [, , , inFlight] = await env.read<readonly [bigint, bigint, bigint, boolean]>(env.dep.pool, POOL, "pending", [0]);
  assert.equal(inFlight, true);
  await assert.rejects(env.flush(), /InFlight|reverted/);
  await assert.rejects(env.as(env.dep.pool, POOL, "expireBatch", [0], env.bob), /BadState|reverted/, "not before the timeout");

  await env.time(121);
  const { ev } = await env.as(env.dep.pool, POOL, "expireBatch", [0], env.bob); // anyone
  assert.ok(ev.some((e) => e.eventName === "BatchExpired"));
  assert.equal(await alice.state(p), STATE.CANCELLED, "the open is taken back");
  await alice.claim(p);
  assert.equal(alice.balance(), usd(10_000), "deposit and fee refunded in full");

  // The answer arrives late: Hyperliquid did fill it. The house takes it, not Alice, and sells it straight back.
  await env.as(env.dep.core, CORE, "setDeferred", [false]);
  const { ev: late } = await env.as(env.dep.core, CORE, "deliver");
  assert.ok(late.some((e) => e.eventName === "LateFill"));
  assert.ok(late.some((e) => e.eventName === "HouseOrderSent"), "the house sold it back at once");
  assert.equal((await env.market())[20], 0n, "the house holds nothing");
  assert.equal(alice.balance(), usd(10_000), "Alice is untouched");
  await env.matched();

  // Fills come only from the core, and the batch half of the pool refuses direct calls.
  await assert.rejects(env.as(env.dep.pool, POOL, "onFill", [(0n << 56n) | 1n, 1n, usd(1)], env.bob), /Unauthorized|reverted/);
  await assert.rejects(env.as(env.dep.batches!, BATCHES, "flush", [0], env.bob), /Unauthorized|reverted/);
});

test("a stop fires where the market is, the jump past it from the trader's deposit, and nobody's order can hold it back", { timeout: 300_000 }, async () => {
  const env = await setup();
  const alice = await env.trader(env.alice);
  const bob = await env.trader(env.bob);
  const p = await alice.open(long(1664n));
  await env.flush();
  const fund0 = await env.read<bigint>(env.dep.pool, POOL, "fund");

  // The price drops through Alice's $57,000 stop. Hyperliquid's book is thin: sells fill 1% under the mark.
  await env.mark(56_900);
  await env.as(env.dep.core, CORE, "setSlip", [100]);
  // Bob queues a short that only sells at $56,800 or more: his own order, in his own batch.
  const b = await bob.open(short(664n, 56_800, 59_000));
  const { ev } = await env.as(env.dep.pool, POOL, "fire", [await env.cellOf(p.commit), true], env.carol);
  assert.ok(ev.some((e) => e.eventName === "FireSettled"), "closed the moment it fired, no batch needed");
  const settled = ev.find((e) => e.eventName === "FireSettled")!.args as { px: bigint };
  assert.equal(settled.px, usd(56_900), "the market had jumped past the $57,000 stop: it closes at the mark");
  const sold = ev.find((e) => e.eventName === "HouseOrderSent")!.args as { lots: bigint; isBuy: boolean };
  assert.equal(sold.lots, 1664n);
  assert.equal(sold.isBuy, false, "the house sold it on Hyperliquid at once");

  // Alice pays the jump to $56,900 from her deposit; only the thin book's slippage below the mark is the house's.
  const out = await alice.claim(p);
  const closeFee = await env.read<bigint>(env.dep.pool, POOL, "openFeeOf", [0, 1664n, usd(56_900)]);
  assert.equal(out.loss, 1664n * usd(3_100) / 10_000n + closeFee);
  assert.equal(out.deficit, 0n, "her deposit covers it");
  const fund1 = await env.read<bigint>(env.dep.pool, POOL, "fund");
  assert.equal(fund1, fund0 + closeFee - 1664n * (usd(56_900) - usd(56_331)) / 10_000n, "the house's slippage past the mark, in the fund");

  // Bob's own order: his limit isn't met by the book, so it's taken back, and only his.
  await env.flush();
  assert.equal(await bob.state(b), STATE.CANCELLED);
  await env.matched();
});

test("a crash past the whole deposit: the trader loses the deposit, the fund pays the rest, never another trader", { timeout: 300_000 }, async () => {
  const env = await setup({ fundSeed: usd(1_500) });
  const alice = await env.trader(env.alice);
  const bob = await env.trader(env.bob);
  const carol = await env.trader(env.carol);
  const a = await alice.open(long(1664n));
  const b = await bob.open(short(1664n));
  await env.flush(); // they cross inside the pool at the mark
  const bobEntry = (await env.read<readonly unknown[]>(env.dep.pool, POOL, "positions", [b.commit]))[9] as bigint;
  assert.equal(bobEntry, usd(60_000));
  const fund0 = await env.read<bigint>(env.dep.pool, POOL, "fund");

  // Nobody fires Alice's $57,000 stop (keepers down) until the price is at $40,000, and the fill is 2% worse.
  await env.mark(40_000);
  await env.as(env.dep.core, CORE, "setSlip", [200]);
  await env.as(env.dep.pool, POOL, "fire", [await env.cellOf(a.commit), true], env.carol);
  const lost = await alice.claim(a);
  const closeFee = await env.read<bigint>(env.dep.pool, POOL, "openFeeOf", [0, 1664n, usd(40_000)]);
  assert.equal(lost.loss, 1664n * usd(20_000) / 10_000n + closeFee, "the stop closed where the crash was, $40,000");
  assert.equal(lost.out, 0n, "Alice loses her whole deposit, and not a cent more");
  assert.equal(lost.deficit, lost.loss - a.deposit, "the rest is a deficit");
  const fund1 = await env.read<bigint>(env.dep.pool, POOL, "fund");
  assert.equal(fund1, fund0 + closeFee - lost.deficit - 1664n * (usd(40_000) - usd(39_200)) / 10_000n, "the fund took the deficit and the house's slippage");
  assert.ok(fund1 < 0n, "more than the fund held");

  // With the fund below zero, nothing new opens, but nothing that exists is touched.
  await assert.rejects(carol.open(long(10n)), /MarketClosed/);
  // Bob's short is paid exactly its own result, to the cent, whatever happened to Alice.
  await bob.close(b, usd(41_000));
  await env.flush();
  const bobExit = (await env.read<readonly unknown[]>(env.dep.pool, POOL, "positions", [b.commit]))[11] as bigint;
  const won = await bob.claim(b);
  const expect = 1664n * (bobEntry - bobExit) / 10_000n - await env.read<bigint>(env.dep.pool, POOL, "openFeeOf", [0, 1664n, bobExit]);
  assert.equal(won.gain, expect, "Bob's gain is his own move, nothing taken off for Alice's stop");
  assert.equal(won.out, b.deposit + expect);
  // Everyone without a part in Alice's position withdraws everything.
  assert.equal(await carol.withdrawAll(), usd(10_000));
  const bobBalance = bob.balance();
  assert.equal(await bob.withdrawAll(), bobBalance);
  await env.matched();
});

test("a flood of orders is just orders: a stop doesn't wait for them, and each flush fits a block", { timeout: 600_000 }, async () => {
  const env = await setup();
  const alice = await env.trader(env.alice);
  const bob = await env.trader(env.bob, usd(50_000));
  const p = await alice.open(long(1664n));
  await env.flush();

  // Bob queues 100 small orders, then the price falls through Alice's stop.
  for (let i = 0; i < 100; i++) await bob.open({ market: 0n, side: 1n, lots: 10n, limitPx: usd(60_100), stopPx: usd(50_000), tpPx: 0n });
  await env.mark(56_900);
  await env.as(env.dep.pool, POOL, "fire", [await env.cellOf(p.commit), true], env.carol);
  assert.ok(await alice.claimable(p), "Alice's stop closed at once, with 100 orders queued");
  const { r } = await env.as(env.dep.pool, POOL, "flush", [0]);
  const [opens] = await env.read<readonly [bigint, bigint, bigint, boolean]>(env.dep.pool, POOL, "pending", [0]);
  assert.equal(opens, 100n - 96n, "a batch takes up to 96 orders; the rest go next");
  assert.ok(r.gasUsed < 15_000_000n, `a full batch fits a block (${r.gasUsed} gas)`);
  await env.flush();
  const [left] = await env.read<readonly [bigint, bigint, bigint, boolean]>(env.dep.pool, POOL, "pending", [0]);
  assert.equal(left, 0n);
  await env.matched();
});

test("who can call what: admin limits, settings locked under open positions, fires only when reached", { timeout: 300_000 }, async () => {
  const env = await setup();
  const alice = await env.trader(env.alice);
  const p = await alice.open(long(1664n, 57_000));
  await env.flush();
  const cell = await env.cellOf(p.commit);

  // Nobody fires a stop the price hasn't reached.
  await assert.rejects(env.as(env.dep.pool, POOL, "fire", [cell, true], env.bob), /NotReached|reverted/);
  // Admin functions are the owner's alone.
  await assert.rejects(env.as(env.dep.pool, POOL, "setCloseOnly", [0, true], env.bob), /Unauthorized|reverted/);
  await assert.rejects(env.as(env.dep.pool, POOL, "setFloatBps", [500], env.bob), /Unauthorized|reverted/);

  // The owner can't move where open positions' stops sit, nor raise the fee on them.
  const m = await env.market();
  const params = {
    listed: true, closeOnly: false, asset: m[2], maxLev: m[3], maxLossBps: m[4], gapBps: m[5], feeBps: m[6], K: m[7],
    bucketWidth: m[8], maxPositionLots: m[9], maxOpenLots: m[10], openLots: 0n, fLong: 0n, fShort: 0n, fundingSeen: 0n,
    seq: 0n, bandWidth: m[16], gapLossBps: m[17], netLots: 0n, pendingNet: 0n, strayLots: 0n,
  };
  await assert.rejects(env.as(env.dep.pool, POOL, "listMarket", [0, { ...params, bucketWidth: (m[8] as bigint) * 2n }]), /BadParams|reverted/);
  await assert.rejects(env.as(env.dep.pool, POOL, "listMarket", [0, { ...params, bandWidth: (m[16] as bigint) * 2n }]), /BadParams|reverted/);
  await assert.rejects(env.as(env.dep.pool, POOL, "listMarket", [0, { ...params, feeBps: Number(m[6]) + 1 }]), /BadParams|reverted/);
  await env.as(env.dep.pool, POOL, "listMarket", [0, { ...params, feeBps: Number(m[6]) - 1, maxOpenLots: (m[10] as bigint) / 2n }]);
  const after = await env.market();
  assert.equal(after[18], 1664n, "the book survives a change of limits");

  // Close-only stops opens, never closes.
  await env.as(env.dep.pool, POOL, "setCloseOnly", [0, true]);
  await assert.rejects(alice.open(long(10n)), /MarketClosed/);
  await alice.close(p, usd(59_000));
  await env.flush();
  assert.equal(await alice.state(p), STATE.CLOSED);

  // A claim, once made, can't be made again (by anyone, with the same proof).
  await alice.claim(p);
  const [c] = await env.pub.getContractEvents({ address: env.dep.pool, abi: POOL, eventName: "Claimed" } as never) as unknown as { transactionHash: Hex }[];
  const input = (await env.pub.getTransaction({ hash: c!.transactionHash })).input;
  await assert.rejects(env.bob.sendTransaction({ to: env.dep.pool, data: input }), /BadState|reverted/);
  await env.matched();
});

test("keeper mode: a stale feed stops firing and opening; a lost answer is expired by the keeper and reported late", { timeout: 300_000 }, async () => {
  const env = await setup({ coreKind: "keeper", hyperliquid: "testnet" });
  const { Keeper } = await import("../src/keeper/keeper.ts");
  const KCORE = artifact(ARTIFACTS.KeeperCore).abi;
  let mark = 60_000;
  let up = true; // whether Hyperliquid answers the keeper
  const filled = new Map<string, { size: number; px: number }>();
  const venue = {
    account: "0x000000000000000000000000000000000000dEaD" as Address,
    prices: async () => ({ BTC: { markPx: mark, funding: 0 }, ETH: { markPx: 1_650, funding: 0 }, SOL: { markPx: 70, funding: 0 }, HYPE: { markPx: 62, funding: 0 } }),
    accountValue: async () => 1_000_000,
    // The order reaches Hyperliquid and fills, but the answer is lost while `up` is false.
    place: async (o: { coins: number; cloid: Hex }) => {
      filled.set(o.cloid, { size: o.coins, px: mark });
      if (!up) throw new Error("connection lost");
      return { size: o.coins, px: mark };
    },
    fillOf: async (cloid: Hex) => filled.get(cloid) ?? null,
  };
  // The keeper's clock follows the chain's.
  const clock = async () => Number((await env.pub.getBlock()).timestamp) * 1000;
  let now = await clock();
  const keeper = new Keeper(env.admin as never, env.pub as never, env.dep, venue, () => now);
  const tick = async () => { now = await clock(); return keeper.tick(); };
  await tick();
  const alice = nodeTrader(env.alice as never, env.pub as never, env.dep);
  await alice.mintTestUsdc(usd(10_000));
  await alice.deposit(usd(10_000));
  const p = await alice.open(long(1664n));
  await tick();
  assert.equal(await alice.state(p), STATE.OPEN);

  // The feed stops for longer than the core allows (3 minutes): nothing fires or opens on an old price.
  await env.time(200);
  await assert.rejects(env.as(env.dep.pool, POOL, "fire", [await env.cellOf(p.commit), true], env.bob), /reverted|Stale/);
  await assert.rejects(alice.open(long(10n)), /Stale|reverted/);

  // The keeper comes back, Alice closes, and the answer from Hyperliquid is lost.
  up = false;
  await tick().catch(() => undefined);
  await alice.close(p, usd(59_000));
  await tick().catch(() => undefined);
  const [, , , stuck] = await env.read<readonly [bigint, bigint, bigint, boolean]>(env.dep.pool, POOL, "pending", [0]);
  assert.equal(stuck, true, "the close is in flight with no answer");

  // Hyperliquid stays unreachable. Two minutes on, the keeper expires the batch: Alice's close is taken back, not
  // lost, and she's still covered by her stop.
  await env.time(121);
  await tick();
  assert.equal(await alice.state(p), STATE.OPEN, "reopened: she can close again");

  // Hyperliquid is back, and it did fill that order: the keeper reports it late, the house takes it and buys it back.
  up = true;
  const from = await env.pub.getBlockNumber();
  await tick();
  const late = await env.pub.getContractEvents({ address: env.dep.pool, abi: POOL, eventName: "LateFill", fromBlock: from } as never);
  assert.equal(late.length, 1, "the late fill was booked, once");
  assert.equal((late[0] as unknown as { args: { filledLots: bigint } }).args.filledLots, 1664n);
  const m = await env.market();
  assert.equal(m[18], 1664n, "Alice's position is still hers");
  for (let i = 0; i < 3 && (await env.market())[20] !== 0n; i++) await tick();
  assert.equal((await env.market())[20], 0n, "the house bought the late sale back");
  await alice.close(p, usd(59_000));
  await tick();
  assert.equal(await alice.state(p), STATE.CLOSED);
});
