/**
 * Hyperliquid as the keeper sees it (mainnet or testnet): marks and funding from its public API, the pool account's
 * value, and immediate-or-cancel orders placed for the pool's account with a trade-only agent ("API wallet") key, as
 * ElysiumCoreWriter's keeper will. Signing is @nktkas/hyperliquid's.
 */
import { ExchangeClient, HttpTransport, InfoClient } from "@nktkas/hyperliquid";
import { keccak256, encodePacked, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { HyperliquidNetwork } from "../deploy/markets.ts";

export interface Quote {
  markPx: number;
  /** Funding per hour, as a share of notional (above zero, longs pay). */
  funding: number;
}

export interface Fill {
  /** Size filled, in coins. */
  size: number;
  /** Average price (0 when nothing filled). */
  px: number;
}

/**
 * A Hyperliquid limit price: at most 5 significant figures and (6 - szDecimals) decimals, integers always allowed.
 * Rounded the trader's way: a buy's limit down, a sell's up, so it never accepts worse than asked.
 */
export function hlPrice(px: number, szDecimals: number, isBuy: boolean): string {
  const maxDec = Math.max(0, 6 - szDecimals);
  // Digits before the first significant one count against the 5 (0.012345 has 5 significant figures).
  const intDigits = Math.floor(Math.log10(Math.abs(px))) + 1;
  const dec = px >= 1e5 ? 0 : Math.max(0, Math.min(maxDec, 5 - intDigits));
  const f = 10 ** dec;
  const v = (isBuy ? Math.floor(px * f) : Math.ceil(px * f)) / f;
  return v.toFixed(dec).replace(/\.?0+$/, "") || "0";
}

/** A size in coins, at the asset's szDecimals. */
export function hlSize(coins: number, szDecimals: number): string {
  return coins.toFixed(szDecimals).replace(/\.?0+$/, "") || "0";
}

/** A Hyperliquid client order id (16 bytes) for a pool batch: unique per pool and batch. */
export function hlCloid(pool: Address, cloid: bigint): Hex {
  return keccak256(encodePacked(["address", "uint64"], [pool, cloid])).slice(0, 34) as Hex;
}

export class Hyperliquid {
  readonly info: InfoClient;
  readonly exchange: ExchangeClient | null;
  private meta: { name: string; szDecimals: number }[] | null = null;

  constructor(readonly network: HyperliquidNetwork, readonly account?: Address, agentKey?: Hex) {
    const transport = new HttpTransport({ isTestnet: network === "testnet" });
    this.info = new InfoClient({ transport });
    this.exchange = agentKey ? new ExchangeClient({ transport, wallet: privateKeyToAccount(agentKey) }) : null;
  }

  async universe() {
    if (!this.meta) this.meta = (await this.info.meta()).universe.map((u) => ({ name: u.name, szDecimals: u.szDecimals }));
    return this.meta;
  }

  async prices(): Promise<Record<string, Quote>> {
    const [meta, ctxs] = await this.info.metaAndAssetCtxs();
    const out: Record<string, Quote> = {};
    meta.universe.forEach((u, i) => {
      const c = ctxs[i];
      if (c?.markPx) out[u.name] = { markPx: Number(c.markPx), funding: Number(c.funding) };
    });
    return out;
  }

  /** The pool account's value in USD (its margin: the float). */
  async accountValue(): Promise<number> {
    if (!this.account) throw new Error("no Hyperliquid account set");
    const s = await this.info.clearinghouseState({ user: this.account });
    return Number(s.marginSummary.accountValue);
  }

  /** The account's perp positions: signed size in coins, per coin. */
  async positions(): Promise<Record<string, number>> {
    if (!this.account) throw new Error("no Hyperliquid account set");
    const s = await this.info.clearinghouseState({ user: this.account });
    return Object.fromEntries(s.assetPositions.map((p) => [p.position.coin, Number(p.position.szi)]));
  }

  /**
   * One immediate-or-cancel order for the pool's account. Idempotent by `cloid`: if Hyperliquid already has an order
   * with it (a keeper restart), its fill is read back instead of placing again.
   */
  async place(o: { asset: number; isBuy: boolean; coins: number; limitPx: number; cloid: Hex }): Promise<Fill> {
    if (!this.exchange || !this.account) throw new Error("trading needs HL_ACCOUNT and HL_AGENT_PK");
    const known = await this.fillOf(o.cloid);
    if (known) return known;
    const sz = (await this.universe())[o.asset]!.szDecimals;
    try {
      const r = await this.exchange.order({
        orders: [{ a: o.asset, b: o.isBuy, p: hlPrice(o.limitPx, sz, o.isBuy), s: hlSize(o.coins, sz), r: false, t: { limit: { tif: "Ioc" } }, c: o.cloid }],
        grouping: "na",
      });
      const st = r.response.data.statuses[0];
      if (st && typeof st === "object" && "filled" in st) return { size: Number(st.filled.totalSz), px: Number(st.filled.avgPx) };
      return { size: 0, px: 0 };
    } catch (e) {
      // An IOC that found nothing to match is an answer (filled 0), not a failure.
      if (/could not immediately match|no resting orders/i.test(String((e as Error).message))) return { size: 0, px: 0 };
      throw e;
    }
  }

  /** What an order (by cloid) filled, if Hyperliquid knows it; null if it doesn't. */
  async fillOf(cloid: Hex): Promise<Fill | null> {
    const s = await this.info.orderStatus({ user: this.account!, oid: cloid });
    if (s.status !== "order") return null;
    const oid = s.order.order.oid;
    const fills = (await this.info.userFills({ user: this.account! })).filter((f) => f.oid === oid);
    const size = fills.reduce((a, f) => a + Number(f.sz), 0);
    const px = size ? fills.reduce((a, f) => a + Number(f.sz) * Number(f.px), 0) / size : 0;
    return { size, px };
  }

  /** Cross margin at `leverage` for the pool's account on an asset (best effort, once at start). */
  async setLeverage(asset: number, leverage: number): Promise<void> {
    await this.exchange?.updateLeverage({ asset, isCross: true, leverage });
  }
}
