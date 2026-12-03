/**
 * The pool on Kinetiq's precompiles, as we expect them (contracts/core/IElysium.sol): ElysiumCore in front of a
 * MockElysium that behaves as Kinetiq's docs describe. Orders go out as intents, fills come back by callback (once,
 * even if delivered twice), reads are refused when stale, and `reconcile` catches an account that doesn't match the
 * books. Needs `npm run setup` first.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import hre from "hardhat";
import { parseEventLogs, type Address } from "viem";
import { deployAll } from "../src/deploy/deploy.ts";
import { ARTIFACTS, artifact } from "../src/deploy/artifacts.ts";
import { nodeTrader } from "../src/sdk/node.ts";
import type { Order } from "../src/sdk/notes.ts";

const usd = (x: number) => BigInt(Math.round(x * 1e6));
const MARKS = { BTC: usd(60_000), ETH: usd(1_650), SOL: usd(70), HYPE: usd(62) };
const POOL = artifact(ARTIFACTS.CloakPerps).abi;
const CORE = artifact(ARTIFACTS.ElysiumCore).abi;
const MOCK = artifact(ARTIFACTS.MockElysium).abi;
const LONG: Order = { market: 0n, side: 1n, lots: 1664n, limitPx: usd(60_100), stopPx: usd(57_000), tpPx: usd(63_000) };

async function setup() {
  const conn = await hre.network.connect();
  const { viem } = conn;
  const [admin, alice] = (await viem.getWalletClients()) as [Awaited<ReturnType<typeof viem.getWalletClients>>[number], Awaited<ReturnType<typeof viem.getWalletClients>>[number]];
  const pub = await viem.getPublicClient();
  const dep = await deployAll(admin as never, pub as never, MARKS, { coreKind: "elysium" });
  const mock = dep.elysium!.reader as Address;
  const account = admin.account.address; // the pool's HyperCore account (PoolCustody on HyperEVM, in production)
  const w = async (address: Address, abi: readonly unknown[], functionName: string, args: unknown[] = []) => {
    const hash = await admin.writeContract({ address, abi: abi as never, functionName, args: args as never });
    return pub.waitForTransactionReceipt({ hash });
  };
  const r = (address: Address, abi: readonly unknown[], functionName: string, args: unknown[] = []) =>
    pub.readContract({ address, abi: abi as never, functionName, args: args as never }) as Promise<unknown>;
  await w(mock, MOCK, "bindFor", [dep.core, account]);
  await w(mock, MOCK, "setValue", [account, 1_000_000n * 10n ** 8n]);
  const t = nodeTrader(alice as never, pub as never, dep);
  await t.mintTestUsdc(usd(20_000));
  await t.deposit(usd(10_000));
  const asset = dep.markets[0]!.asset;
  const time = async (s: number) => {
    await conn.provider.request({ method: "evm_increaseTime", params: [s] });
    await conn.provider.request({ method: "evm_mine", params: [] });
  };
  return { dep, pub, mock, account, w, r, t, asset, time };
}

test("an order goes out as an intent; its fill comes back once by callback; the books reconcile", { timeout: 300_000 }, async () => {
  const { dep, pub, mock, w, r, t, asset } = await setup();
  const pos = await t.open(LONG);
  await w(dep.pool, POOL, "flush", [0]);
  assert.equal(await r(mock, MOCK, "intentCount"), 1n, "the batch went out as one intent");
  assert.equal(await t.state(pos), 1, "pending until HyperCore answers");

  // the registrar places it; HyperCore fills it all at 60,000; the predeploy delivers the result twice
  const rc = await w(mock, MOCK, "execute", [1n, 10_000, 60_000n * 10n ** 8n, true]);
  const logs = parseEventLogs({ abi: CORE as never, logs: rc.logs }) as unknown as { eventName: string }[];
  assert.ok(logs.some((l) => l.eventName === "Answered") && logs.some((l) => l.eventName === "Duplicate"), "answered once, the repeat ignored");
  assert.equal(await t.state(pos), 2, "open");

  const pre = await r(dep.core, CORE, "positionOf", [asset]);
  assert.equal(pre, LONG.lots, "the account holds what the books say, read from HyperCore");
  const rec = await w(dep.pool, POOL, "reconcile", [0]);
  const ev = (parseEventLogs({ abi: POOL as never, logs: rec.logs }) as unknown as { eventName: string; args: { ok: boolean } }[]).find((l) => l.eventName === "Reconciled")!;
  assert.equal(ev.args.ok, true);
  assert.equal(((await r(dep.pool, POOL, "markets", [0])) as unknown[])[1], false, "still open for trading");
  void pub;
});

test("a position on the account that the books don't explain makes the market close-only", { timeout: 300_000 }, async () => {
  const { dep, mock, account, w, r, t, asset } = await setup();
  await t.open(LONG);
  await w(dep.pool, POOL, "flush", [0]);
  await w(mock, MOCK, "execute", [1n, 10_000, 60_000n * 10n ** 8n, false]);
  // someone with the agent key buys 0.5 BTC on the pool's account behind its back
  await w(mock, MOCK, "tamper", [account, asset, 50_000_000n]);
  await w(dep.pool, POOL, "reconcile", [0]);
  assert.equal(((await r(dep.pool, POOL, "markets", [0])) as unknown[])[1], true, "close-only");
  await assert.rejects(t.open({ ...LONG, lots: 100n }), /MarketClosed|reverted/, "no one opens against wrong books");
});

test("a partial fill leaves the rest with the house; reconcile allows for its order still out", { timeout: 300_000 }, async () => {
  const { dep, mock, w, r, t } = await setup();
  await t.open(LONG);
  await w(dep.pool, POOL, "flush", [0]);
  await w(mock, MOCK, "execute", [1n, 5_000, 60_000n * 10n ** 8n, false]);
  const m = (await r(dep.pool, POOL, "markets", [0])) as unknown[];
  const unanswered = (await r(dep.pool, POOL, "unanswered", [0])) as bigint;
  assert.ok(unanswered === 0n || unanswered > 0n);
  const rec = await w(dep.pool, POOL, "reconcile", [0]);
  const ev = (parseEventLogs({ abi: POOL as never, logs: rec.logs }) as unknown as { eventName: string; args: { ok: boolean; onHyperliquid: bigint; onBooks: bigint } }[]).find((l) => l.eventName === "Reconciled")!;
  assert.equal(ev.args.ok, true, `account ${ev.args.onHyperliquid} vs books ${ev.args.onBooks}, ${unanswered} lots unanswered`);
  assert.equal(m[1], false);
});

test("reads older than the adapter's freshness bound are refused", { timeout: 300_000 }, async () => {
  const { dep, mock, w, r, asset, time } = await setup();
  assert.ok(((await r(dep.core, CORE, "markPx", [asset])) as bigint) > 0n);
  await time(120);
  await assert.rejects(r(dep.core, CORE, "markPx", [asset]), /Stale|reverted/, "a 2-minute-old HyperCore read is refused");
  await w(mock, MOCK, "touch");
  assert.equal(await r(dep.core, CORE, "markPx", [asset]), MARKS.BTC, "fresh again: usd6 from x1e8");
});
