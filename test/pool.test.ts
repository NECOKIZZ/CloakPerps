/**
 * The whole flow on Hardhat's in-process chain, with real proofs: deposit, open, a batch netted to the (mock)
 * Hyperliquid, a stop fired by price, a close, claims, withdrawals, a gap paid by the fund, and a new device finding
 * every note again from the memos. Needs `npm run setup` first.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import hre from "hardhat";
import { parseEventLogs, type Address } from "viem";
import { deployAll } from "../src/deploy/deploy.ts";
import { ARTIFACTS, artifact } from "../src/deploy/artifacts.ts";
import { nodeTrader } from "../src/sdk/node.ts";
import { STATE } from "../src/sdk/trader.ts";
import type { Order } from "../src/sdk/notes.ts";

const usd = (x: number) => BigInt(Math.round(x * 1e6));
const POOL = artifact(ARTIFACTS.CloakPerps).abi;
const CORE = artifact(ARTIFACTS.MockHyperCore).abi;

async function setup() {
  const { viem } = await hre.network.connect();
  const [admin, alice, bob] = await viem.getWalletClients();
  const pub = await viem.getPublicClient();
  const dep = await deployAll(admin as never, pub as never, { BTC: usd(60_000), ETH: usd(1_650), SOL: usd(70), HYPE: usd(62) });
  const as = async (address: Address, abi: typeof POOL, functionName: string, args: unknown[], by = admin!) => {
    const hash = await by.writeContract({ address, abi, functionName, args } as never);
    return pub.waitForTransactionReceipt({ hash });
  };
  const read = <T>(address: Address, abi: typeof POOL, functionName: string, args: unknown[] = []) =>
    pub.readContract({ address, abi, functionName, args } as never) as Promise<T>;
  const trader = async (w: typeof alice, secret?: bigint) => {
    const t = nodeTrader(w as never, pub as never, dep, secret);
    if (secret === undefined) {
      await t.mintTestUsdc(usd(20_000));
      await t.deposit(usd(10_000));
    }
    return t;
  };
  const flush = async () => parseEventLogs({ abi: POOL, logs: (await as(dep.pool, POOL, "flush", [0])).logs }) as unknown as { eventName: string; args: Record<string, unknown> }[];
  const hlPosition = async () => (await read<readonly bigint[]>(dep.core, CORE, "assets", [0]))[3];
  return { dep, pub, admin: admin!, alice: alice!, bob: bob!, as, read, trader, flush, hlPosition };
}

test("a long and a short net out, a stop fires, both claim and withdraw", { timeout: 300_000 }, async () => {
  const env = await setup();
  const alice = await env.trader(env.alice);
  const bob = await env.trader(env.bob);

  // Alice: $10k long at up to $60,100, stop $57,000, take-profit $63,000. Bob: a smaller short.
  const aPos = await alice.open({ market: 0n, side: 1n, lots: 1664n, limitPx: usd(60_100), stopPx: usd(57_000), tpPx: usd(63_000) });
  const bPos = await bob.open({ market: 0n, side: 0n, lots: 664n, limitPx: usd(59_900), stopPx: usd(62_000), tpPx: 0n });

  // One batch: 1664 bought, 664 sold, so only 1000 lots go to Hyperliquid.
  const ev = await env.flush();
  const sent = ev.find((e) => e.eventName === "BatchSent")!.args as { isBuy: boolean; lots: bigint };
  assert.equal(sent.isBuy, true);
  assert.equal(sent.lots, 1000n);
  assert.equal(await env.hlPosition(), 1000n, "the pool's Hyperliquid account holds only the net");
  const aState = await alice.read<readonly unknown[]>("positions", [aPos.commit]);
  assert.equal(aState[2], STATE.OPEN);
  assert.equal(aState[9], usd(60_000), "at the batch's fill");

  // BTC falls to $56,900: Alice's stop cell fires; anyone may call it.
  await env.as(env.dep.core, CORE, "setMark", [0, usd(56_900)]);
  await env.as(env.dep.pool, POOL, "fire", [aState[14], true], env.bob);
  await env.flush();
  assert.equal(await env.hlPosition(), -664n, "Alice's 1664 lots closed; Bob's short remains");

  await bob.close(bPos, usd(57_000));
  await env.flush();
  assert.equal(await env.hlPosition(), 0n);

  // Alice lost about $516 (stop) + fees; Bob gained about $205 less fees.
  const a = await alice.claim(aPos);
  const b = await bob.claim(bPos);
  assert.ok(a.loss > usd(500) && a.loss < usd(560) && a.deficit === 0n, `alice ${a.loss}`);
  assert.ok(b.gain > usd(190) && b.gain < usd(210), `bob ${b.gain}`);

  const aOut = await alice.withdrawAll();
  const bOut = await bob.withdrawAll();
  assert.ok(aOut < usd(10_000) && bOut > usd(10_000));
  assert.ok((await env.read<bigint>(env.dep.pool, POOL, "fund")) > 0n, "fees went to the backup fund");
});

test("a take-profit fires at its price; a crash through a stop closes where the market is, the fund only past the deposit", { timeout: 300_000 }, async () => {
  const env = await setup();
  const alice = await env.trader(env.alice);
  await alice.deposit(usd(5_000));
  const p1 = await alice.open({ market: 0n, side: 1n, lots: 1000n, limitPx: usd(60_100), stopPx: usd(58_000), tpPx: usd(61_000) });
  // 10x long, stop $59,000 (its book cell's edge is $59,100: stops round toward the entry, firing a little early).
  const p2 = await alice.open({ market: 0n, side: 1n, lots: 1000n, limitPx: usd(60_100), stopPx: usd(59_000), tpPx: 0n });
  await env.flush();

  await env.as(env.dep.core, CORE, "setMark", [0, usd(61_050)]);
  await env.as(env.dep.pool, POOL, "fire", [(await alice.read<readonly unknown[]>("positions", [p1.commit]))[14], false]);
  await env.flush();
  const won = await alice.claim(p1);
  assert.ok(won.gain > 0n && won.loss === 0n);

  // A crash straight through the stop: the mark is already 20% down when it fires, and the house's sale fills 4% below
  // that. Alice closes at the mark: her deposit pays the jump, and the fund only what's past her whole deposit.
  await env.as(env.dep.core, CORE, "setMark", [0, usd(48_000)]);
  await env.as(env.dep.core, CORE, "setSlip", [400]);
  const fundBefore = await env.read<bigint>(env.dep.pool, POOL, "fund");
  await env.as(env.dep.pool, POOL, "fire", [(await alice.read<readonly unknown[]>("positions", [p2.commit]))[14], true]);
  const lost = await alice.claim(p2);
  const closeFee = await env.read<bigint>(env.dep.pool, POOL, "openFeeOf", [0, 1000n, usd(48_000)]);
  const entry = (await alice.read<readonly unknown[]>("positions", [p2.commit]))[9] as bigint;
  assert.equal(lost.loss, 1000n * (entry - usd(48_000)) / 10_000n + closeFee, "the loss where the market was when it fired");
  assert.equal(lost.out, 0n, "her whole deposit, never more");
  assert.equal(lost.deficit, lost.loss - p2.deposit);
  const fundAfter = await env.read<bigint>(env.dep.pool, POOL, "fund");
  assert.equal(fundAfter, fundBefore + closeFee - lost.deficit - 1000n * (usd(48_000) - usd(46_080)) / 10_000n, "the fund: the deficit and the house's slippage");
});

test("a new device finds every note and position again from the memos, and only its owner's", { timeout: 300_000 }, async () => {
  const env = await setup();
  const alice = await env.trader(env.alice);
  const bob = await env.trader(env.bob); // someone else's memos in the same pool
  const open: Order = { market: 0n, side: 1n, lots: 500n, limitPx: usd(60_100), stopPx: usd(58_000), tpPx: 0n };
  const pos = await alice.open(open);
  await bob.open({ ...open, side: 0n, limitPx: usd(59_900), stopPx: usd(62_000) });
  await env.flush();
  const balance = alice.balance();

  const again = await env.trader(env.alice, alice.secret);
  const found = await again.recover();
  assert.deepEqual(found, { notes: 1, positions: 1 });
  assert.equal(again.balance(), balance, "the change note, with its amount");
  assert.equal(again.positions[0]!.commit, pos.commit);
  assert.equal(again.positions[0]!.deposit, pos.deposit, "the hidden deposit, from the memo");

  // And it can act on what it found: close, claim, withdraw.
  await again.close(again.positions[0]!, usd(59_000));
  await env.flush();
  await again.claim(again.positions[0]!);
  const out = await again.withdrawAll();
  assert.ok(out > usd(9_900), `withdrew ${out}`);
  assert.deepEqual(await alice.recover(), { notes: 0, positions: 0 }, "nothing left, as the first device sees it too");
});
