/**
 * The whole flow on Hardhat's in-process chain, with real proofs: deposit, open, a batch netted to the (mock)
 * Hyperliquid, a stop fired by price, a claim, a withdrawal. Needs `npm run setup` first.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import hre from "hardhat";
import { parseEventLogs, type Address } from "viem";
import { MarginTree, newMarginNote, nullifierOf, ownerKey, positionCommit, randomField, type MarginNote, type Order } from "../src/sdk/notes.ts";
import { minDeposit, type MarketParams } from "../src/sdk/rules.ts";
import { prove } from "../src/sdk/prove.ts";
import poseidon from "poseidon-solidity";

const usd = (x: number) => BigInt(Math.round(x * 1e6));
const BTC: MarketParams = { K: 10_000n, maxLev: 10n, maxLossBps: 8000n, gapBps: 500n, feeBps: 5n };

async function deploy() {
  const { viem } = await hre.network.connect();
  const [admin, alice, bob] = await viem.getWalletClients();
  const pub = await viem.getPublicClient();
  // Poseidon from poseidon-solidity's fixed, compact bytecode (compiled from source it's far over the size limits).
  const deployRaw = async (bytecode: `0x${string}`) => {
    const hash = await admin!.deployContract({ abi: [], bytecode });
    return { address: (await pub.waitForTransactionReceipt({ hash })).contractAddress! };
  };
  const t3 = await deployRaw(poseidon.PoseidonT3.bytecode as `0x${string}`);
  const t5 = await deployRaw(poseidon.PoseidonT5.bytecode as `0x${string}`);
  const usdc = await viem.deployContract("TestUSDC");
  const core = await viem.deployContract("MockHyperCore");
  const v = await Promise.all(["OpenVerifier", "OwnVerifier", "ClaimVerifier", "SpendVerifier"].map((n) => viem.deployContract(n)));
  const pool = await viem.deployContract(
    "CloakPerps",
    [usdc.address, core.address, v[0]!.address, v[1]!.address, v[2]!.address, v[3]!.address],
    { libraries: { "npm/poseidon-solidity@0.0.5/PoseidonT3.sol:PoseidonT3": t3.address, "npm/poseidon-solidity@0.0.5/PoseidonT5.sol:PoseidonT5": t5.address } },
  );
  await core.write.setAsset([0, usd(60_000), BTC.K]);
  await pool.write.listMarket([0, {
    listed: true, closeOnly: false, asset: 0, maxLev: 10, maxLossBps: 8000, gapBps: 500, feeBps: 5, K: BTC.K,
    bucketWidth: usd(50), maxPositionLots: 100_000n, maxOpenLots: 1_000_000n, openLots: 0n, fLong: 0n, fShort: 0n,
    fundingSeen: 0n, seq: 0n,
  }]);
  return { viem, pub, admin: admin!, alice: alice!, bob: bob!, usdc, core, pool };
}

type Env = Awaited<ReturnType<typeof deploy>>;

/** One trader: their keys, their notes, and a mirror of the pool's margin tree. */
class Trader {
  readonly secret = randomField();
  readonly pk = ownerKey(this.secret);
  notes: MarginNote[] = [];
  constructor(readonly env: Env, readonly wallet: Env["alice"], readonly tree: MarginTree) {}

  async syncTree() {
    const logs = await this.env.pub.getContractEvents({ address: this.env.pool.address, abi: this.env.pool.abi, eventName: "Leaf", fromBlock: 0n });
    for (const l of logs.slice(this.tree.leaves.length)) this.tree.insert((l.args as { leaf: bigint }).leaf);
  }

  async deposit(amount: bigint) {
    const { usdc, pool } = this.env;
    await usdc.write.mint([this.wallet.account.address, amount]);
    await usdc.write.approve([pool.address, amount], { account: this.wallet.account });
    const note = newMarginNote(amount, this.pk);
    await pool.write.deposit([amount, this.pk, note.salt], { account: this.wallet.account });
    await this.syncTree();
    note.index = this.tree.leaves.indexOf(note.leaf);
    this.notes.push(note);
  }

  async open(o: Order, deposit: bigint) {
    const { pool } = this.env;
    const note = this.notes.shift()!;
    const fee = await pool.read.openFeeOf([Number(o.market), o.lots, o.limitPx]);
    const change = newMarginNote(note.amount - deposit - fee, this.pk);
    const positionSalt = randomField();
    const commit = positionCommit(o, deposit, this.pk, positionSalt);
    const { pathElements, pathIndices } = this.tree.path(note.index!);
    const nullifier = nullifierOf(note.salt, this.secret);
    const { proof } = await prove("open", {
      root: this.tree.root(), nullifier, changeCommit: change.leaf, positionCommit: commit,
      market: o.market, side: o.side, lots: o.lots, limitPx: o.limitPx, stopPx: o.stopPx, tpPx: o.tpPx, openFee: fee,
      K: BTC.K, maxLev: BTC.maxLev, maxLossBps: BTC.maxLossBps, gapBps: BTC.gapBps, feeBps: BTC.feeBps,
      amount: note.amount, secret: this.secret, salt: note.salt, pathElements, pathIndices, deposit,
      changeSalt: change.salt, positionSalt,
    });
    await pool.write.open([proof, {
      root: this.tree.root(), nullifier, changeCommit: change.leaf, positionCommit: commit, market: Number(o.market),
      long: o.side === 1n, lots: o.lots, limitPx: o.limitPx, stopPx: o.stopPx, tpPx: o.tpPx,
    }], { account: this.wallet.account });
    await this.syncTree();
    change.index = this.tree.leaves.indexOf(change.leaf);
    this.notes.push(change);
    return { order: o, deposit, salt: positionSalt, commit };
  }

  async requestClose(pos: { order: Order; deposit: bigint; salt: bigint; commit: bigint }, exitLimit: bigint) {
    const { pool } = this.env;
    const action = await pool.read.closeAction([pos.commit, exitLimit]);
    const o = pos.order;
    const { proof } = await prove("own", {
      positionCommit: pos.commit, market: o.market, side: o.side, lots: o.lots, limitPx: o.limitPx, stopPx: o.stopPx,
      tpPx: o.tpPx, action, deposit: pos.deposit, secret: this.secret, positionSalt: pos.salt,
    });
    await pool.write.requestClose([proof, pos.commit, exitLimit], { account: this.wallet.account });
  }

  async claim(pos: { order: Order; deposit: bigint; salt: bigint; commit: bigint }) {
    const { pool } = this.env;
    const [gain, loss] = await pool.read.outcomeOf([pos.commit]);
    const net = pos.deposit + gain - loss;
    const out = net > 0n ? net : 0n, deficit = net < 0n ? -net : 0n;
    const nn = newMarginNote(out, this.pk);
    const o = pos.order;
    const { proof } = await prove("claim", {
      positionCommit: pos.commit, market: o.market, side: o.side, lots: o.lots, limitPx: o.limitPx, stopPx: o.stopPx,
      tpPx: o.tpPx, gain, loss, deficit, newCommit: nn.leaf, deposit: pos.deposit, secret: this.secret,
      positionSalt: pos.salt, out, newSalt: nn.salt,
    });
    await pool.write.claim([proof, pos.commit, deficit, nn.leaf], { account: this.wallet.account });
    await this.syncTree();
    nn.index = this.tree.leaves.indexOf(nn.leaf);
    this.notes.push(nn);
    return { gain, loss, deficit, out };
  }

  async withdrawAll(to: Address) {
    const { pool } = this.env;
    let total = 0n;
    for (const note of this.notes.splice(0)) {
      if (note.amount === 0n) continue;
      const change = newMarginNote(0n, this.pk);
      const { pathElements, pathIndices } = this.tree.path(note.index!);
      const nullifier = nullifierOf(note.salt, this.secret);
      const { proof } = await prove("spend", {
        root: this.tree.root(), nullifier, changeCommit: change.leaf, amountOut: note.amount, recipient: BigInt(to),
        amount: note.amount, secret: this.secret, salt: note.salt, pathElements, pathIndices, changeSalt: change.salt,
      });
      await pool.write.spend([proof, this.tree.root(), nullifier, change.leaf, note.amount, to], { account: this.wallet.account });
      await this.syncTree();
      total += note.amount;
    }
    return total;
  }
}

async function flush(env: Env) {
  const hash = await env.pool.write.flush([0]);
  const r = await env.pub.waitForTransactionReceipt({ hash });
  return parseEventLogs({ abi: env.pool.abi, logs: r.logs });
}

test("a long and a short net out, a stop fires, both claim and withdraw", { timeout: 300_000 }, async () => {
  const env = await deploy();
  const tree = new MarginTree();
  const alice = new Trader(env, env.alice, tree);
  const bob = new Trader(env, env.bob, tree);
  await alice.deposit(usd(10_000));
  await bob.deposit(usd(10_000));

  // Alice: $10k long at up to $60,100, stop $57,000, take-profit $63,000. Bob: a smaller short.
  const aOrder: Order = { market: 0n, side: 1n, lots: 1664n, limitPx: usd(60_100), stopPx: usd(57_000), tpPx: usd(63_000) };
  const bOrder: Order = { market: 0n, side: 0n, lots: 664n, limitPx: usd(59_900), stopPx: usd(62_000), tpPx: 0n };
  const aPos = await alice.open(aOrder, minDeposit(BTC, aOrder));
  const bPos = await bob.open(bOrder, minDeposit(BTC, bOrder));

  // One batch: 1664 bought, 664 sold, so only 1000 lots go to Hyperliquid.
  const ev = await flush(env);
  const sent = ev.find((e) => e.eventName === "BatchSent")!.args as { isBuy: boolean; lots: bigint };
  assert.equal(sent.isBuy, true);
  assert.equal(sent.lots, 1000n);
  assert.equal((await env.core.read.assets([0]))[3], 1000n, "the pool's Hyperliquid account holds only the net");
  const aState = await env.pool.read.positions([aPos.commit]);
  assert.equal(aState[2], 2, "Alice's position is open");
  assert.equal(aState[9], usd(60_000), "at the batch's fill");

  // BTC falls to $56,900: Alice's stop cell ($57,000, shifted by no funding) fires; anyone may call it.
  await env.core.write.setMark([0, usd(56_900)]);
  const cell = aState[14] as `0x${string}`;
  await env.pool.write.fire([cell, true], { account: env.bob.account });
  await flush(env);
  assert.equal((await env.core.read.assets([0]))[3], -664n, "Alice's 1664 lots closed; Bob's short remains");

  // Bob closes his short at the new price.
  await bob.requestClose(bPos, usd(57_000));
  await flush(env);
  assert.equal((await env.core.read.assets([0]))[3], 0n);

  // Alice lost about $516 (stop) + fees; Bob gained about $205 less fees.
  const a = await alice.claim(aPos);
  const b = await bob.claim(bPos);
  assert.ok(a.loss > usd(500) && a.loss < usd(560) && a.deficit === 0n, `alice ${a.loss}`);
  assert.ok(b.gain > usd(190) && b.gain < usd(210), `bob ${b.gain}`);

  const aOut = await alice.withdrawAll(env.alice.account.address);
  const bOut = await bob.withdrawAll(env.bob.account.address);
  assert.equal(await env.usdc.read.balanceOf([env.alice.account.address]), aOut);
  assert.ok(aOut < usd(10_000) && bOut > usd(10_000));
  assert.ok((await env.pool.read.fund()) > 0n, "fees went to the backup fund");
});

test("a take-profit fires, and a gap past a stop is paid by the fund", { timeout: 300_000 }, async () => {
  const env = await deploy();
  const tree = new MarginTree();
  const alice = new Trader(env, env.alice, tree);
  await alice.deposit(usd(10_000));
  await alice.deposit(usd(10_000));
  const tp: Order = { market: 0n, side: 1n, lots: 1000n, limitPx: usd(60_100), stopPx: usd(58_000), tpPx: usd(61_000) };
  const p1 = await alice.open(tp, minDeposit(BTC, tp));
  // 10x long, stop $59,000: the deposit covers the stop plus a 5% gap, not a 20% crash.
  const tight: Order = { market: 0n, side: 1n, lots: 1000n, limitPx: usd(60_100), stopPx: usd(59_000), tpPx: 0n };
  const p2 = await alice.open(tight, minDeposit(BTC, tight));
  await flush(env);

  await env.core.write.setMark([0, usd(61_050)]);
  await env.pool.write.fire([(await env.pool.read.positions([p1.commit]))[14] as `0x${string}`, false]);
  await flush(env);
  const won = await alice.claim(p1);
  assert.ok(won.gain > 0n && won.loss === 0n);

  // A crash straight through the stop: the mock fills the forced close 4% below the mark.
  await env.core.write.setMark([0, usd(48_000)]);
  await env.core.write.setSlip([400]);
  await env.pool.write.fire([(await env.pool.read.positions([p2.commit]))[14] as `0x${string}`, true]);
  await flush(env);
  const fundBefore = await env.pool.read.fund();
  const lost = await alice.claim(p2);
  assert.ok(lost.deficit > 0n, "the deposit couldn't cover a 20% gap");
  assert.equal(await env.pool.read.fund(), fundBefore + (await env.pool.read.openFeeOf([0, 1000n, usd(46_080)])) - lost.deficit);
});
