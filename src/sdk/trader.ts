/**
 * A trader's client: keys, notes, the margin tree mirrored from the pool's events, and the five actions (deposit,
 * open, close, claim, withdraw) with their proofs. Every new note is also posted as an encrypted memo, so `recover()`
 * finds all of a trader's notes and positions again from the chain, on any device, from their secret alone.
 *
 * Runs in browsers and Node: ABIs and the prover are passed in (src/sdk/node.ts supplies Node's).
 */
import { encodeFunctionData, type Abi, type Address, type Hex, type PublicClient, type WalletClient } from "viem";
import type { Deployment } from "../deploy/types.ts";
import { MarginTree, marginLeaf, newMarginNote, nullifierOf, ownerKey, positionCommit, randomField, type MarginNote, type Order } from "./notes.ts";
import { minDeposit, type MarketParams } from "./rules.ts";
import type { Prover } from "./prove.ts";
import { MARGIN, POSITION, memoKey, openMemo, sealMemo } from "./memo.ts";

export interface Position {
  order: Order;
  deposit: bigint;
  salt: bigint;
  commit: bigint;
}

export interface TraderDeps {
  abis: { pool: Abi; usdc: Abi };
  prove: Prover;
  /**
   * Sends a private action's calldata through a relay and returns the transaction hash, so the trader's wallet never
   * sends open, close, claim or withdraw. Without one, the wallet sends them (fine for tests, not for privacy).
   */
  relay?: (data: Hex) => Promise<Hex>;
}

/** The pool's private actions: sent through the relay when there is one. */
const PRIVATE = new Set(["open", "requestClose", "claim", "spend"]);

/** Position states on chain. */
export const STATE = { NONE: 0, PENDING_OPEN: 1, OPEN: 2, PENDING_CLOSE: 3, CLOSED: 4, CANCELLED: 5, CLAIMED: 6 } as const;

export class Trader {
  readonly pk: bigint;
  notes: MarginNote[] = [];
  positions: Position[] = [];
  readonly tree = new MarginTree();
  private readonly key: Promise<CryptoKey>;

  constructor(
    readonly wallet: WalletClient,
    readonly pub: PublicClient,
    readonly dep: Deployment,
    readonly deps: TraderDeps,
    readonly secret: bigint = randomField(),
  ) {
    this.pk = ownerKey(secret);
    this.key = memoKey(secret);
  }

  private get account() {
    return this.wallet.account!;
  }

  private async write(address: Address, abi: Abi, functionName: string, args: unknown[]) {
    const hash = this.deps.relay && PRIVATE.has(functionName) && address === this.dep.pool
      ? await this.deps.relay(encodeFunctionData({ abi, functionName, args } as never))
      : await this.wallet.writeContract({ address, abi, functionName, args, account: this.account, chain: this.wallet.chain } as never);
    const r = await this.pub.waitForTransactionReceipt({ hash });
    if (r.status !== "success") throw new Error(`${functionName} reverted: ${hash}`);
    return r;
  }

  read<T>(functionName: string, args: unknown[] = []): Promise<T> {
    return this.pub.readContract({ address: this.dep.pool, abi: this.deps.abis.pool, functionName, args } as never) as Promise<T>;
  }

  private memo(kind: number, amount: bigint, salt: bigint): Promise<Hex> {
    return this.key.then((k) => sealMemo(k, { kind, amount, salt }));
  }

  /** Brings the mirror of the margin tree up to date from the pool's Leaf events. */
  async sync(): Promise<void> {
    const logs = await this.pub.getContractEvents({ address: this.dep.pool, abi: this.deps.abis.pool, eventName: "Leaf", fromBlock: BigInt(this.dep.block) } as never);
    for (const l of (logs as unknown as { args: { leaf: bigint } }[]).slice(this.tree.leaves.length)) this.tree.insert(l.args.leaf);
  }

  private async keep(note: MarginNote) {
    await this.sync();
    note.index = this.tree.leaves.lastIndexOf(note.leaf);
    if (note.index < 0) throw new Error("note not found in the tree");
    this.notes.push(note);
  }

  /**
   * Every unspent margin note and every unclaimed position of this secret, found from the chain's memos. Replaces
   * what this client held.
   */
  async recover(): Promise<{ notes: number; positions: number }> {
    await this.sync();
    const key = await this.key;
    const memos = (await this.pub.getContractEvents({ address: this.dep.pool, abi: this.deps.abis.pool, eventName: "Memo", fromBlock: BigInt(this.dep.block) } as never)) as unknown as { args: { note: bigint; data: Hex } }[];
    const notes: MarginNote[] = [];
    const positions: Position[] = [];
    for (const m of memos) {
      const body = await openMemo(key, m.args.data);
      if (!body) continue;
      if (body.kind === MARGIN) {
        if (body.amount === 0n) continue; // an empty change note: nothing to spend
        if (marginLeaf(body.amount, this.pk, body.salt) !== m.args.note) continue;
        if (await this.read<boolean>("nullified", [nullifierOf(body.salt, this.secret)])) continue;
        const index = this.tree.leaves.indexOf(m.args.note);
        if (index >= 0) notes.push({ amount: body.amount, salt: body.salt, leaf: m.args.note, index });
      } else if (body.kind === POSITION) {
        const p = await this.read<readonly unknown[]>("positions", [m.args.note]);
        const state = p[2] as number;
        if (state === STATE.NONE || state === STATE.CLAIMED) continue;
        const order: Order = { market: BigInt(p[0] as number), side: p[1] ? 1n : 0n, lots: p[4] as bigint, limitPx: p[5] as bigint, stopPx: p[6] as bigint, tpPx: p[7] as bigint };
        if (positionCommit(order, body.amount, this.pk, body.salt) !== m.args.note) continue;
        positions.push({ order, deposit: body.amount, salt: body.salt, commit: m.args.note });
      }
    }
    this.notes = notes;
    this.positions = positions;
    return { notes: notes.length, positions: positions.length };
  }

  async params(market: number): Promise<MarketParams> {
    const m = await this.read<readonly unknown[]>("markets", [market]);
    return { maxLev: BigInt(m[3] as number), maxLossBps: BigInt(m[4] as number), gapBps: BigInt(m[5] as number), feeBps: BigInt(m[6] as number), K: m[7] as bigint };
  }

  /** Test USDC only: mint some first (anyone may). */
  async mintTestUsdc(amount: bigint) {
    await this.write(this.dep.usdc, this.deps.abis.usdc, "mint", [this.account.address, amount]);
  }

  async deposit(amount: bigint): Promise<MarginNote> {
    await this.write(this.dep.usdc, this.deps.abis.usdc, "approve", [this.dep.pool, amount]);
    const note = newMarginNote(amount, this.pk);
    await this.write(this.dep.pool, this.deps.abis.pool, "deposit", [amount, this.pk, note.salt, await this.memo(MARGIN, amount, note.salt)]);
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
    if (i < 0) throw new Error("No single margin note holds enough. Deposit more.");
    const note = this.notes.splice(i, 1)[0]!;
    try {
      await this.sync();
      const change = newMarginNote(note.amount - dep - fee, this.pk);
      const positionSalt = randomField();
      const commit = positionCommit(o, dep, this.pk, positionSalt);
      const root = this.tree.root();
      const { pathElements, pathIndices } = this.tree.path(note.index!);
      const nullifier = nullifierOf(note.salt, this.secret);
      const { proof } = await this.deps.prove("open", {
        root, nullifier, changeCommit: change.leaf, positionCommit: commit, market: o.market, side: o.side, lots: o.lots,
        limitPx: o.limitPx, stopPx: o.stopPx, tpPx: o.tpPx, openFee: fee, K: m.K, maxLev: m.maxLev,
        maxLossBps: m.maxLossBps, gapBps: m.gapBps, feeBps: m.feeBps, amount: note.amount, secret: this.secret,
        salt: note.salt, pathElements, pathIndices, deposit: dep, changeSalt: change.salt, positionSalt,
      });
      await this.write(this.dep.pool, this.deps.abis.pool, "open", [proof, {
        root, nullifier, changeCommit: change.leaf, positionCommit: commit, market: Number(o.market), long: o.side === 1n,
        lots: o.lots, limitPx: o.limitPx, stopPx: o.stopPx, tpPx: o.tpPx,
      }, await this.memo(MARGIN, change.amount, change.salt), await this.memo(POSITION, dep, positionSalt)]);
      await this.keep(change);
      const pos = { order: o, deposit: dep, salt: positionSalt, commit };
      this.positions.push(pos);
      return pos;
    } catch (e) {
      this.notes.push(note);
      throw e;
    }
  }

  async close(p: Position, exitLimit: bigint) {
    const action = await this.read<bigint>("closeAction", [p.commit, exitLimit]);
    const o = p.order;
    const { proof } = await this.deps.prove("own", {
      positionCommit: p.commit, market: o.market, side: o.side, lots: o.lots, limitPx: o.limitPx, stopPx: o.stopPx,
      tpPx: o.tpPx, action, deposit: p.deposit, secret: this.secret, positionSalt: p.salt,
    });
    await this.write(this.dep.pool, this.deps.abis.pool, "requestClose", [proof, p.commit, exitLimit]);
  }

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
    const { proof } = await this.deps.prove("claim", {
      positionCommit: p.commit, market: o.market, side: o.side, lots: o.lots, limitPx: o.limitPx, stopPx: o.stopPx,
      tpPx: o.tpPx, gain, loss, deficit, newCommit: nn.leaf, deposit: p.deposit, secret: this.secret,
      positionSalt: p.salt, out, newSalt: nn.salt,
    });
    await this.write(this.dep.pool, this.deps.abis.pool, "claim", [proof, p.commit, deficit, nn.leaf, await this.memo(MARGIN, out, nn.salt)]);
    this.positions = this.positions.filter((x) => x.commit !== p.commit);
    await this.keep(nn);
    return { gain, loss, deficit, out };
  }

  /** `amount` out of the private balance to `to` (from the largest notes first). */
  async withdraw(amount: bigint | "all", to: Address = this.account.address): Promise<bigint> {
    let left = amount === "all" ? this.balance() : amount;
    if (left > this.balance()) throw new Error("More than the private balance.");
    let total = 0n;
    this.notes.sort((a, b) => (b.amount > a.amount ? 1 : -1));
    while (left > 0n) {
      const note = this.notes.shift()!;
      const take = note.amount < left ? note.amount : left;
      try {
        await this.sync();
        const change = newMarginNote(note.amount - take, this.pk);
        const root = this.tree.root();
        const { pathElements, pathIndices } = this.tree.path(note.index!);
        const nullifier = nullifierOf(note.salt, this.secret);
        const { proof } = await this.deps.prove("spend", {
          root, nullifier, changeCommit: change.leaf, amountOut: take, recipient: BigInt(to), amount: note.amount,
          secret: this.secret, salt: note.salt, pathElements, pathIndices, changeSalt: change.salt,
        });
        await this.write(this.dep.pool, this.deps.abis.pool, "spend", [proof, root, nullifier, change.leaf, take, to, await this.memo(MARGIN, change.amount, change.salt)]);
        if (change.amount > 0n) await this.keep(change);
      } catch (e) {
        this.notes.push(note);
        throw e;
      }
      left -= take;
      total += take;
    }
    return total;
  }

  async withdrawAll(to?: Address): Promise<bigint> {
    return this.withdraw("all", to);
  }

  balance(): bigint {
    return this.notes.reduce((s, n) => s + n.amount, 0n);
  }
}
