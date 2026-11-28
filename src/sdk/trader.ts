/**
 * A trader's client: keys, notes, the margin tree mirrored from the pool's events, and the five actions (deposit,
 * open, close, claim, withdraw) with their proofs. Works against any deployment viem can reach.
 *
 * Keys: one secret opens every note. Here it's passed in; an app derives it from a wallet signature, as Cloak does.
 */
import type { Address, Hex, PublicClient, WalletClient } from "viem";
import { ARTIFACTS, artifact } from "../deploy/artifacts.ts";
import type { Deployment } from "../deploy/deploy.ts";
import { MarginTree, newMarginNote, nullifierOf, ownerKey, positionCommit, randomField, type MarginNote, type Order } from "./notes.ts";
import { minDeposit, type MarketParams } from "./rules.ts";
import { prove } from "./prove.ts";

const POOL = artifact(ARTIFACTS.CloakPerps).abi;
const USDC = artifact(ARTIFACTS.TestUSDC).abi;

export interface Position {
  order: Order;
  deposit: bigint;
  salt: bigint;
  commit: bigint;
}

export class Trader {
  readonly pk: bigint;
  notes: MarginNote[] = [];
  readonly tree = new MarginTree();

  constructor(
    readonly wallet: WalletClient,
    readonly pub: PublicClient,
    readonly dep: Deployment,
    readonly secret: bigint = randomField(),
  ) {
    this.pk = ownerKey(secret);
  }

  private get account() {
    return this.wallet.account!;
  }

  private async write(address: Address, abi: typeof POOL, functionName: string, args: unknown[]) {
    const hash = await this.wallet.writeContract({ address, abi: abi as never, functionName, args: args as never, account: this.account, chain: this.wallet.chain });
    const r = await this.pub.waitForTransactionReceipt({ hash });
    if (r.status !== "success") throw new Error(`${functionName} reverted: ${hash}`);
    return r;
  }

  read<T>(functionName: string, args: unknown[] = []): Promise<T> {
    return this.pub.readContract({ address: this.dep.pool, abi: POOL as never, functionName, args: args as never }) as Promise<T>;
  }

  /** Brings the mirror of the margin tree up to date from the pool's Leaf events. */
  async sync(): Promise<void> {
    const logs = await this.pub.getContractEvents({ address: this.dep.pool, abi: POOL as never, eventName: "Leaf", fromBlock: BigInt(this.dep.block) });
    for (const l of logs.slice(this.tree.leaves.length)) this.tree.insert((l as unknown as { args: { leaf: bigint } }).args.leaf);
  }

  private async keep(note: MarginNote) {
    await this.sync();
    note.index = this.tree.leaves.lastIndexOf(note.leaf);
    if (note.index < 0) throw new Error("note not found in the tree");
    this.notes.push(note);
  }

  async params(market: number): Promise<MarketParams> {
    const m = await this.read<readonly unknown[]>("markets", [market]);
    return { maxLev: BigInt(m[3] as number), maxLossBps: BigInt(m[4] as number), gapBps: BigInt(m[5] as number), feeBps: BigInt(m[6] as number), K: m[7] as bigint };
  }

  /** Test USDC only: mint some first (anyone may). */
  async mintTestUsdc(amount: bigint) {
    await this.write(this.dep.usdc, USDC, "mint", [this.account.address, amount]);
  }

  async deposit(amount: bigint): Promise<MarginNote> {
    await this.write(this.dep.usdc, USDC, "approve", [this.dep.pool, amount]);
    const note = newMarginNote(amount, this.pk);
    await this.write(this.dep.pool, POOL, "deposit", [amount, this.pk, note.salt]);
    await this.keep(note);
    return note;
  }

  /** The smallest deposit the rules allow for an order. */
  async minDeposit(o: Order): Promise<bigint> {
    return minDeposit(await this.params(Number(o.market)), o);
  }

  async open(o: Order, deposit?: bigint): Promise<Position> {
    const m = await this.params(Number(o.market));
    const dep = deposit ?? minDeposit(m, o);
    const fee = await this.read<bigint>("openFeeOf", [Number(o.market), o.lots, o.limitPx]);
    const i = this.notes.findIndex((n) => n.amount >= dep + fee);
    if (i < 0) throw new Error("no margin note holds enough: deposit more");
    const note = this.notes.splice(i, 1)[0]!;
    await this.sync();
    const change = newMarginNote(note.amount - dep - fee, this.pk);
    const positionSalt = randomField();
    const commit = positionCommit(o, dep, this.pk, positionSalt);
    const root = this.tree.root();
    const { pathElements, pathIndices } = this.tree.path(note.index!);
    const nullifier = nullifierOf(note.salt, this.secret);
    const { proof } = await prove("open", {
      root, nullifier, changeCommit: change.leaf, positionCommit: commit, market: o.market, side: o.side, lots: o.lots,
      limitPx: o.limitPx, stopPx: o.stopPx, tpPx: o.tpPx, openFee: fee, K: m.K, maxLev: m.maxLev,
      maxLossBps: m.maxLossBps, gapBps: m.gapBps, feeBps: m.feeBps, amount: note.amount, secret: this.secret,
      salt: note.salt, pathElements, pathIndices, deposit: dep, changeSalt: change.salt, positionSalt,
    });
    await this.write(this.dep.pool, POOL, "open", [proof, {
      root, nullifier, changeCommit: change.leaf, positionCommit: commit, market: Number(o.market), long: o.side === 1n,
      lots: o.lots, limitPx: o.limitPx, stopPx: o.stopPx, tpPx: o.tpPx,
    }]);
    await this.keep(change);
    return { order: o, deposit: dep, salt: positionSalt, commit };
  }

  async close(p: Position, exitLimit: bigint) {
    const action = await this.read<bigint>("closeAction", [p.commit, exitLimit]);
    const o = p.order;
    const { proof } = await prove("own", {
      positionCommit: p.commit, market: o.market, side: o.side, lots: o.lots, limitPx: o.limitPx, stopPx: o.stopPx,
      tpPx: o.tpPx, action, deposit: p.deposit, secret: this.secret, positionSalt: p.salt,
    });
    await this.write(this.dep.pool, POOL, "requestClose", [proof, p.commit, exitLimit]);
  }

  /** A position's state on chain: 1 pending open, 2 open, 3 pending close, 4 closed, 5 cancelled, 6 claimed. */
  async state(p: Position): Promise<number> {
    return (await this.read<readonly unknown[]>("positions", [p.commit]))[2] as number;
  }

  /** Whether the position can be claimed now (closed, fired and filled, or cancelled). */
  async claimable(p: Position): Promise<boolean> {
    try {
      await this.read("outcomeOf", [p.commit]);
      return true;
    } catch {
      return false;
    }
  }

  async claim(p: Position) {
    const [gain, loss] = await this.read<readonly [bigint, bigint, bigint]>("outcomeOf", [p.commit]);
    const net = p.deposit + gain - loss;
    const out = net > 0n ? net : 0n, deficit = net < 0n ? -net : 0n;
    const nn = newMarginNote(out, this.pk);
    const o = p.order;
    const { proof } = await prove("claim", {
      positionCommit: p.commit, market: o.market, side: o.side, lots: o.lots, limitPx: o.limitPx, stopPx: o.stopPx,
      tpPx: o.tpPx, gain, loss, deficit, newCommit: nn.leaf, deposit: p.deposit, secret: this.secret,
      positionSalt: p.salt, out, newSalt: nn.salt,
    });
    await this.write(this.dep.pool, POOL, "claim", [proof, p.commit, deficit, nn.leaf]);
    await this.keep(nn);
    return { gain, loss, deficit, out };
  }

  /** Every margin note out to `to`. */
  async withdrawAll(to: Address = this.account.address): Promise<bigint> {
    let total = 0n;
    for (const note of this.notes.splice(0)) {
      if (note.amount === 0n) continue;
      await this.sync();
      const change = newMarginNote(0n, this.pk);
      const root = this.tree.root();
      const { pathElements, pathIndices } = this.tree.path(note.index!);
      const nullifier = nullifierOf(note.salt, this.secret);
      const { proof } = await prove("spend", {
        root, nullifier, changeCommit: change.leaf, amountOut: note.amount, recipient: BigInt(to), amount: note.amount,
        secret: this.secret, salt: note.salt, pathElements, pathIndices, changeSalt: change.salt,
      });
      await this.write(this.dep.pool, POOL, "spend", [proof, root, nullifier, change.leaf, note.amount, to]);
      total += note.amount;
    }
    return total;
  }

  balance(): bigint {
    return this.notes.reduce((s, n) => s + n.amount, 0n);
  }
}

export type { Hex };
