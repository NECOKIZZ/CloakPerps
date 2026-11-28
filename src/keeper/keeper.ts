/**
 * The keeper: every tick it (1) feeds paper Hyperliquid with Hyperliquid's real prices and funding, (2) fires every
 * book cell the price has reached, (3) flushes every market with orders waiting. Anyone can run one: firing and
 * flushing are open to all, only feeding the mock needs its feeder key.
 */
import type { Address, Hex, PublicClient, WalletClient } from "viem";
import { ARTIFACTS, artifact } from "../deploy/artifacts.ts";
import { MARKETS } from "../deploy/markets.ts";
import type { Deployment } from "../deploy/deploy.ts";

const POOL = artifact(ARTIFACTS.CloakPerps).abi;
const CORE = artifact(ARTIFACTS.MockHyperCore).abi;

export interface Quote {
  markPx: number;
  /** Hyperliquid's funding rate per hour, as a share of notional (above zero, longs pay). */
  funding: number;
}

export interface PriceSource {
  prices(): Promise<Record<string, Quote>>;
}

/** Hyperliquid's own mark prices and funding rates, from its public info API. */
export class HyperliquidPrices implements PriceSource {
  constructor(readonly url = "https://api.hyperliquid.xyz/info") {}
  async prices(): Promise<Record<string, Quote>> {
    const res = await fetch(this.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type: "metaAndAssetCtxs" }) });
    if (!res.ok) throw new Error(`Hyperliquid info: HTTP ${res.status}`);
    const [meta, ctxs] = (await res.json()) as [{ universe: { name: string }[] }, { markPx: string; funding: string }[]];
    const out: Record<string, Quote> = {};
    meta.universe.forEach((u, i) => { out[u.name] = { markPx: Number(ctxs[i]!.markPx), funding: Number(ctxs[i]!.funding) }; });
    return out;
  }
}

export interface TickReport {
  fed: string[];
  fired: { cell: Hex; byStop: boolean }[];
  flushed: number[];
}

interface CellState { lots: bigint; epoch: number; market: number; long: boolean; stopCell: bigint; tpCell: bigint }
const TP_NONE_LONG = 2n ** 63n - 1n;
const TP_NONE_SHORT = -(2n ** 63n);

export class Keeper {
  readonly cells = new Set<Hex>();
  private scannedTo: bigint;
  private fundingHour: Record<string, number> = {};
  private fundingCum: Record<string, bigint> = {};

  constructor(
    readonly wallet: WalletClient,
    readonly pub: PublicClient,
    readonly dep: Deployment,
    readonly source: PriceSource | null,
    readonly now: () => number = Date.now,
  ) {
    this.scannedTo = BigInt(dep.block) - 1n;
  }

  private async write(address: Address, abi: typeof POOL, functionName: string, args: unknown[]) {
    const { request } = await this.pub.simulateContract({ address, abi: abi as never, functionName, args: args as never, account: this.wallet.account! });
    const hash = await this.wallet.writeContract(request as never);
    const r = await this.pub.waitForTransactionReceipt({ hash });
    if (r.status !== "success") throw new Error(`${functionName} reverted: ${hash}`);
    return r;
  }

  private read<T>(address: Address, abi: typeof POOL, functionName: string, args: unknown[] = []): Promise<T> {
    return this.pub.readContract({ address, abi: abi as never, functionName, args: args as never }) as Promise<T>;
  }

  /** Paper Hyperliquid: the mock's marks follow Hyperliquid's, and its cumulative funding accrues hourly. */
  async feed(): Promise<string[]> {
    if (!this.source) return [];
    const quotes = await this.source.prices();
    const fed: string[] = [];
    const hour = Math.floor(this.now() / 3_600_000);
    for (const m of MARKETS) {
      const q = quotes[m.coin];
      if (!q || !(q.markPx > 0)) continue;
      const mark = BigInt(Math.round(q.markPx * 1e6));
      const [current, cum] = await Promise.all([
        this.read<bigint>(this.dep.core, CORE, "markPx", [m.asset]),
        this.read<bigint>(this.dep.core, CORE, "cumulativeFunding", [m.asset]),
      ]);
      if (current !== mark) {
        await this.write(this.dep.core, CORE, "setMark", [m.asset, mark]);
        fed.push(m.coin);
      }
      this.fundingCum[m.coin] ??= cum;
      const last = this.fundingHour[m.coin];
      if (last !== undefined && hour > last) {
        // Each hour on Hyperliquid, a long pays rate x mark per coin.
        const accrued = BigInt(Math.round(q.funding * Number(mark))) * BigInt(hour - last);
        this.fundingCum[m.coin] = this.fundingCum[m.coin]! + accrued;
        await this.write(this.dep.core, CORE, "setFunding", [m.asset, this.fundingCum[m.coin]]);
      }
      this.fundingHour[m.coin] = hour;
    }
    return fed;
  }

  /** Every cell a position has ever opened into, from the pool's events. */
  async scan(): Promise<void> {
    const head = await this.pub.getBlockNumber();
    if (head <= this.scannedTo) return;
    const logs = await this.pub.getContractEvents({ address: this.dep.pool, abi: POOL as never, eventName: "Opened", fromBlock: this.scannedTo + 1n, toBlock: head });
    for (const l of logs) this.cells.add((l as unknown as { args: { cell: Hex } }).args.cell);
    this.scannedTo = head;
  }

  /** Which cells the price has reached, and by which edge. */
  async reached(): Promise<{ cell: Hex; byStop: boolean }[]> {
    const out: { cell: Hex; byStop: boolean }[] = [];
    const marketState = new Map<number, { mark: bigint; fLong: bigint; fShort: bigint; w: bigint }>();
    for (const key of this.cells) {
      const c = await this.read<readonly [bigint, number, number, boolean, bigint, bigint]>(this.dep.pool, POOL, "cells", [key]);
      const cell: CellState = { lots: c[0], epoch: c[1], market: c[2], long: c[3], stopCell: c[4], tpCell: c[5] };
      if (cell.lots === 0n) continue;
      let s = marketState.get(cell.market);
      if (!s) {
        const m = await this.read<readonly unknown[]>(this.dep.pool, POOL, "markets", [cell.market]);
        const asset = m[2] as number, w = m[8] as bigint;
        const [fLong, fShort, seen] = [m[12] as bigint, m[13] as bigint, m[14] as bigint];
        const [mark, coreFunding] = await Promise.all([
          this.read<bigint>(this.dep.core, CORE, "markPx", [asset]),
          this.read<bigint>(this.dep.core, CORE, "cumulativeFunding", [asset]),
        ]);
        const d = coreFunding - seen; // funding the pool hasn't taken in yet: fire() pokes it first
        s = { mark, fLong: fLong + d, fShort: fShort - d, w };
        marketState.set(cell.market, s);
      }
      const byStop = cell.long ? s.mark <= cell.stopCell * s.w + s.fLong : s.mark >= cell.stopCell * s.w - s.fShort;
      const byTp = cell.long ? cell.tpCell !== TP_NONE_LONG && s.mark >= cell.tpCell * s.w
        : cell.tpCell !== TP_NONE_SHORT && s.mark <= cell.tpCell * s.w;
      if (byStop || byTp) out.push({ cell: key, byStop });
    }
    return out;
  }

  async tick(): Promise<TickReport> {
    const fed = await this.feed();
    await this.scan();
    const fired: TickReport["fired"] = [];
    for (const f of await this.reached()) {
      try {
        await this.write(this.dep.pool, POOL, "fire", [f.cell, f.byStop]);
        fired.push(f);
      } catch {
        // Someone else fired it first, or the price moved back: next tick decides again.
      }
    }
    const flushed: number[] = [];
    for (const m of this.dep.markets) {
      const [opens, closes, fires, inFlight] = await this.read<readonly [bigint, bigint, bigint, boolean]>(this.dep.pool, POOL, "pending", [m.id]);
      if (!inFlight && opens + closes + fires > 0n) {
        await this.write(this.dep.pool, POOL, "flush", [m.id]);
        flushed.push(m.id);
      }
    }
    return { fed, fired, flushed };
  }
}
