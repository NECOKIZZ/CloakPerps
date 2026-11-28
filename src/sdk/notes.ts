/**
 * Notes, as circuits/lib/notes.circom defines them, and the margin tree as the contract keeps it.
 */
import { poseidon1, poseidon2, poseidon4, poseidon10 } from "poseidon-lite";

/** BN254's scalar field: every note value lives in it. */
export const FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;

/** A random field element (248 bits, below the field's size). */
export function randomField(): bigint {
  const b = crypto.getRandomValues(new Uint8Array(31));
  return BigInt("0x" + Array.from(b, (x) => x.toString(16).padStart(2, "0")).join(""));
}

export const ownerKey = (secret: bigint) => poseidon1([secret]);
export const marginLeaf = (amount: bigint, ownerPk: bigint, salt: bigint) => poseidon4([1n, amount, ownerPk, salt]);
export const nullifierOf = (salt: bigint, secret: bigint) => poseidon2([salt, secret]);

/** A position's public order. Prices in usd6 per coin; side 1 long, 0 short; tpPx 0 for none. */
export interface Order {
  market: bigint;
  side: 0n | 1n;
  lots: bigint;
  limitPx: bigint;
  stopPx: bigint;
  tpPx: bigint;
}

export function positionCommit(o: Order, deposit: bigint, ownerPk: bigint, salt: bigint): bigint {
  return poseidon10([2n, o.market, o.side, o.lots, o.limitPx, o.stopPx, o.tpPx, deposit, ownerPk, salt]);
}

export interface MarginNote {
  amount: bigint;
  salt: bigint;
  leaf: bigint;
  /** Where it sits in the tree, once inserted. */
  index?: number;
}

export function newMarginNote(amount: bigint, ownerPk: bigint, salt = randomField()): MarginNote {
  return { amount, salt, leaf: marginLeaf(amount, ownerPk, salt) };
}

export interface PositionNote {
  order: Order;
  deposit: bigint;
  salt: bigint;
  commit: bigint;
}

// ---------------------------------------------------------------------------------------------------------------
// The margin tree: an incremental Poseidon Merkle tree, empty leaves 0 (contracts/MarginTree.sol)
// ---------------------------------------------------------------------------------------------------------------

export const DEPTH = 20;

export const ZEROS: bigint[] = (() => {
  const z = [0n];
  for (let i = 0; i < DEPTH; i++) z.push(poseidon2([z[i]!, z[i]!]));
  return z;
})();

export class MarginTree {
  readonly leaves: bigint[] = [];

  insert(leaf: bigint): number {
    this.leaves.push(leaf);
    return this.leaves.length - 1;
  }

  root(): bigint {
    let level = this.leaves.slice();
    for (let d = 0; d < DEPTH; d++) {
      const next: bigint[] = [];
      for (let i = 0; i < level.length; i += 2) next.push(poseidon2([level[i]!, level[i + 1] ?? ZEROS[d]!]));
      level = next.length ? next : [ZEROS[d + 1]!];
    }
    return level[0] ?? ZEROS[DEPTH]!;
  }

  path(index: number): { pathElements: bigint[]; pathIndices: number[] } {
    const pathElements: bigint[] = [], pathIndices: number[] = [];
    let level = this.leaves.slice();
    let i = index;
    for (let d = 0; d < DEPTH; d++) {
      const sib = i ^ 1;
      pathElements.push(level[sib] ?? ZEROS[d]!);
      pathIndices.push(i & 1);
      const next: bigint[] = [];
      for (let j = 0; j < level.length; j += 2) next.push(poseidon2([level[j]!, level[j + 1] ?? ZEROS[d]!]));
      level = next;
      i >>= 1;
    }
    return { pathElements, pathIndices };
  }
}
