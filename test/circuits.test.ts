/**
 * The circuits accept what the rules allow and reject what they don't (needs `npm run setup` first).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { MarginTree, newMarginNote, nullifierOf, ownerKey, positionCommit, randomField, type Order } from "../src/sdk/notes.ts";
import { checkOpen, feeOf, minDeposit, type MarketParams } from "../src/sdk/rules.ts";
import { prove, satisfies } from "../src/sdk/prove-node.ts";

const BTC: MarketParams = { K: 10_000n, maxLev: 10n, maxLossBps: 8000n, gapBps: 500n, feeBps: 5n };
const usd = (x: number) => BigInt(Math.round(x * 1e6));

function openInput(o: Order, deposit: bigint, amount = usd(10_000)) {
  const secret = randomField();
  const pk = ownerKey(secret);
  const tree = new MarginTree();
  tree.insert(randomField()); // someone else's note
  const note = newMarginNote(amount, pk);
  const index = tree.insert(note.leaf);
  const { pathElements, pathIndices } = tree.path(index);
  const fee = feeOf(BTC, o.lots, o.limitPx);
  const changeSalt = randomField(), positionSalt = randomField();
  const change = amount - deposit - fee;
  return {
    root: tree.root(),
    nullifier: nullifierOf(note.salt, secret),
    changeCommit: newMarginNote(change < 0n ? 0n : change, pk, changeSalt).leaf,
    positionCommit: positionCommit(o, deposit, pk, positionSalt),
    market: o.market, side: o.side, lots: o.lots, limitPx: o.limitPx, stopPx: o.stopPx, tpPx: o.tpPx,
    openFee: fee, K: BTC.K, maxLev: BTC.maxLev, maxLossBps: BTC.maxLossBps, gapBps: BTC.gapBps, feeBps: BTC.feeBps,
    amount, secret, salt: note.salt, pathElements, pathIndices, deposit, changeSalt, positionSalt,
  };
}

// $10k long at a $60,100 limit, stop $57,000, take-profit $63,000
const long: Order = { market: 0n, side: 1n, lots: 1664n, limitPx: usd(60_100), stopPx: usd(57_000), tpPx: usd(63_000) };

test("open: the minimum deposit proves, and the integer rules agree with the circuit", async () => {
  const d = minDeposit(BTC, long);
  assert.equal(checkOpen(BTC, long, d).ok, true);
  assert.equal(checkOpen(BTC, long, d - 1n).ok, false);
  const { publicSignals } = await prove("open", openInput(long, d));
  assert.equal(publicSignals.length, 16);
  assert.equal(await satisfies("open", openInput(long, d - 1n)), false, "one usd6 under the minimum must fail");
});

test("open: refuses a stop on the wrong side, a take-profit on the wrong side, and leverage above 10x", async () => {
  const d = minDeposit(BTC, long);
  assert.equal(await satisfies("open", openInput({ ...long, stopPx: usd(60_200) }, d)), false);
  assert.equal(await satisfies("open", openInput({ ...long, tpPx: usd(59_000) }, d)), false);
  const tight: Order = { ...long, stopPx: usd(60_000) }; // a $100 stop: the leverage cap binds
  const dt = minDeposit(BTC, tight);
  assert.ok(tight.lots * tight.limitPx <= 10n * dt * BTC.K);
  assert.equal(await satisfies("open", openInput(tight, dt)), true);
  assert.equal(await satisfies("open", openInput(tight, dt - 1n)), false, "11x must fail");
});

test("open: no take-profit is allowed; a short works the other way round", async () => {
  const none = { ...long, tpPx: 0n };
  assert.equal(await satisfies("open", openInput(none, minDeposit(BTC, none))), true);
  const short: Order = { market: 0n, side: 0n, lots: 1664n, limitPx: usd(59_900), stopPx: usd(63_000), tpPx: usd(57_000) };
  assert.equal(await satisfies("open", openInput(short, minDeposit(BTC, short))), true);
});

test("open: can't lock more than the note holds", async () => {
  const d = minDeposit(BTC, long);
  assert.equal(await satisfies("open", openInput(long, d, d)), false, "the open fee doesn't fit");
});

test("claim: out - deficit = deposit + gain - loss, with one of them zero", async () => {
  const secret = randomField(), pk = ownerKey(secret), salt = randomField(), newSalt = randomField();
  const deposit = usd(1_300);
  const commit = positionCommit(long, deposit, pk, salt);
  const base = { positionCommit: commit, market: long.market, side: long.side, lots: long.lots, limitPx: long.limitPx,
    stopPx: long.stopPx, tpPx: long.tpPx, deposit, secret, positionSalt: salt, newSalt };
  const ok = (gain: bigint, loss: bigint, deficit: bigint, out: bigint) =>
    satisfies("claim", { ...base, gain, loss, deficit, out, newCommit: newMarginNote(out, pk, newSalt).leaf });
  assert.equal(await ok(usd(200), 0n, 0n, usd(1_500)), true);
  assert.equal(await ok(0n, usd(500), 0n, usd(800)), true);
  assert.equal(await ok(0n, usd(1_400), usd(100), 0n), true, "a deficit beyond the deposit");
  assert.equal(await ok(usd(200), 0n, 0n, usd(1_501)), false, "can't take more");
  assert.equal(await ok(0n, usd(1_400), usd(200), usd(100)), false, "can't claim a deficit and keep money");
});
