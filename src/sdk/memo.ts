/**
 * Memos: each new note's private details, encrypted to its owner and posted on chain (the pool's Memo event), so any
 * device holding the owner's secret finds its notes again. AES-256-GCM with WebCrypto (browsers and Node alike).
 *
 *   key    = keccak256("cloaked-perps memo key" || secret)
 *   memo   = iv (12 bytes) || AES-GCM(kind (1) || amount (8, big-endian) || salt (32))
 *
 * kind 1 is a margin note (amount = its amount), kind 2 a position (amount = its deposit).
 */
import { keccak256, toBytes, toHex, concat, type Hex } from "viem";

export const MARGIN = 1;
export const POSITION = 2;

export interface MemoBody {
  kind: number;
  amount: bigint;
  salt: bigint;
}

export async function memoKey(secret: bigint): Promise<CryptoKey> {
  const raw = toBytes(keccak256(concat([toHex("cloaked-perps memo key"), toHex(secret, { size: 32 })])));
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function sealMemo(key: CryptoKey, body: MemoBody): Promise<Hex> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plain = toBytes(concat([toHex(body.kind, { size: 1 }), toHex(body.amount, { size: 8 }), toHex(body.salt, { size: 32 })]));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plain));
  return toHex(concat([iv, ct]));
}

/** The memo's body, or null when it isn't this key's. */
export async function openMemo(key: CryptoKey, data: Hex): Promise<MemoBody | null> {
  const bytes = toBytes(data);
  if (bytes.length !== 12 + 41 + 16) return null;
  try {
    const plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.slice(0, 12) }, key, bytes.slice(12)));
    const h = toHex(plain);
    return { kind: Number(`0x${h.slice(2, 4)}`), amount: BigInt(`0x${h.slice(4, 20)}`), salt: BigInt(`0x${h.slice(20)}`) };
  } catch {
    return null;
  }
}
