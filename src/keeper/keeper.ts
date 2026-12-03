/**
 * The keeper. Every tick it:
 *   1. feeds the pool's Hyperliquid adapter: marks and funding (and, on a real account, the account's value);
 *   2. places every order the pool asked for on Hyperliquid and reports the fill (keeper mode, ElysiumCoreWriter's
 *      shape: the contract emits an intent, the keeper's trade-only agent key places it, the result comes back);
 *   3. fires every book cell the price has reached (each closes at its price at once, and the house sells it);
 *   4. flushes every market with orders waiting, expires a batch Hyperliquid never answered, and keeps the house
 *      selling back whatever it holds.
 * Anyone can run 3 and 4; 1 and 2 need the adapter's keeper (or the mock's feeder) key.
 */
import type { Address, Hex, PublicClient, WalletClient } from "viem";
import { ARTIFACTS, artifact } from "../deploy/artifacts.ts";
import { MARKETS } from "../deploy/markets.ts";
import type { Deployment } from "../deploy/types.ts";
import { Hyperliquid, hlCloid, type Fill, type Quote } from "./hyperliquid.ts";

export type { Quote } from "./hyperliquid.ts";

const POOL = artifact(ARTIFACTS.CloakPerps).abi;
const MOCK = artifact(ARTIFACTS.MockHyperCore).abi;
const KCORE = artifact(ARTIFACTS.KeeperCore).abi;

export interface PriceSource {
  prices(): Promise<Record<string, Quote>>;
}

/** A Hyperliquid account the keeper trades for the pool (Hyperliquid itself, or a stand-in in tests). */
export interface TradingVenue extends PriceSource {
  readonly account?: Address;
  accountValue(): Promise<number>;
  /** The account's position per coin (signed size in coins), for the pool's reconcile check. */
  positions?(): Promise<Record<string, number>>;
  place(o: { asset: number; isBuy: boolean; coins: number; limitPx: number; cloid: Hex }): Promise<Fill>;
  /** What an order (by cloid) filled, if the venue knows it; null if it doesn't. */
  fillOf(cloid: Hex): Promise<Fill | null>;
}

/** Hyperliquid mainnet's prices (paper mode's default source). */
export class HyperliquidPrices implements PriceSource {
  private readonly hl: Hyperliquid;
  constructor(network: "mainnet" | "testnet" = "mainnet") {
    this.hl = new Hyperliquid(network);
  }
  prices() {
    return this.hl.prices();
  }
}

export interface TickReport {
  fed: string[];
  orders: { cloid: string; lots: string; px: string }[];
  fired: { cell: Hex; byStop: boolean }[];
  flushed: number[];
}

const TP_NONE_LONG = 2n ** 63n - 1n;
const TP_NONE_SHORT = -(2n ** 63n);
/** keeper mode: feed at least this often (the adapter refuses marks older than its maxAge), or when a mark moves. */
const FEED_EVERY_MS = 20_000;
const FEED_MOVE = 0.0005;
/** The pool's BATCH_TIMEOUT, seconds: a batch unanswered this long is expired. */
const BATCH_TIMEOUT = 120n;

export class Keeper {
  readonly cells = new Set<Hex>();
  private scannedTo: bigint;
  private intentsTo: bigint;
  private fundingHour: Record<string, number> = {};
  private fundingCum: Record<string, bigint> = {};
  private lastFeed = 0;
  private lastMarks: Record<string, number> = {};
  private K: Record<number, bigint> = {};

  constructor(
    readonly wallet: WalletClient,
    readonly pub: PublicClient,
    readonly dep: Deployment,
    /** Prices (paper mode), or the pool's Hyperliquid account (keeper mode). */
    readonly source: PriceSource | TradingVenue | null,
    readonly now: () => number = Date.now,
  ) {
    this.scannedTo = BigInt(dep.block) - 1n;
    this.intentsTo = BigInt(dep.block) - 1n;
  }

  private get trading(): TradingVenue | null {
    return this.dep.coreKind === "keeper" && this.source && "place" in this.source ? this.source : null;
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

  private async lotsPerCoin(market: number): Promise<bigint> {
    return (this.K[market] ??= (await this.read<readonly unknown[]>(this.dep.pool, POOL, "markets", [market]))[7] as bigint);
  }

  /** Funding accrues hourly: a long pays rate x mark per coin each hour (Hyperliquid's schedule). */
  private accrue(coin: string, q: Quote, mark: bigint, hour: number, onChain: bigint): bigint {
    this.fundingCum[coin] ??= onChain;
    const last = this.fundingHour[coin];
    if (last !== undefined && hour > last) this.fundingCum[coin]! += BigInt(Math.round(q.funding * Number(mark))) * BigInt(hour - last);
    this.fundingHour[coin] = hour;
    return this.fundingCum[coin]!;
  }

  async feed(): Promise<string[]> {
    if (!this.source) return [];
    const quotes = await this.source.prices();
    const hour = Math.floor(this.now() / 3_600_000);
    if (this.dep.coreKind === "paper") {
      const fed: string[] = [];
      for (const m of this.dep.markets) {
        const q = quotes[m.coin];
        if (!q || !(q.markPx > 0)) continue;
        const mark = BigInt(Math.round(q.markPx * 1e6));
        const [current, cum] = await Promise.all([
          this.read<bigint>(this.dep.core, MOCK, "markPx", [m.asset]),
          this.read<bigint>(this.dep.core, MOCK, "cumulativeFunding", [m.asset]),
        ]);
        if (current !== mark) { await this.write(this.dep.core, MOCK, "setMark", [m.asset, mark]); fed.push(m.coin); }
        const next = this.accrue(m.coin, q, mark, hour, cum);
        if (next !== cum) await this.write(this.dep.core, MOCK, "setFunding", [m.asset, next]);
      }
      return fed;
    }
    // keeper mode: one feed transaction, when due.
    const moved = this.dep.markets.some((m) => {
      const q = quotes[m.coin], last = this.lastMarks[m.coin];
      return q && (!last || Math.abs(q.markPx / last - 1) >= FEED_MOVE);
    });
    const hourTurned = this.dep.markets.some((m) => this.fundingHour[m.coin] !== undefined && this.fundingHour[m.coin] !== hour);
    if (!moved && !hourTurned && this.now() - this.lastFeed < FEED_EVERY_MS) return [];
    const ids: number[] = [], marks: bigint[] = [], fundings: bigint[] = [];
    for (const m of this.dep.markets) {
      const q = quotes[m.coin];
      if (!q || !(q.markPx > 0)) continue;
      const mark = BigInt(Math.round(q.markPx * 1e6));
      const onChain = (await this.read<readonly [bigint, bigint]>(this.dep.core, KCORE, "assets", [m.asset]))[1];
      ids.push(m.asset); marks.push(mark); fundings.push(this.accrue(m.coin, q, mark, hour, onChain));
      this.lastMarks[m.coin] = q.markPx;
    }
    const value = this.trading?.account ? BigInt(Math.round((await this.trading.accountValue()) * 1e6)) : 0n;
    await this.write(this.dep.core, KCORE, "feed", [ids, marks, fundings, value]);
    this.lastFeed = this.now();
    await this.reconcile();
    return this.dep.markets.map((m) => m.coin);
  }

  /**
   * keeper mode: posts the account's real positions (in the pool's lots) and asks the pool to check them against its
   * books, market by market. A mismatch makes that market close-only. (With the read precompile the pool reads the
   * positions itself and anyone can run the check.)
   */
  async reconcile(): Promise<number[]> {
    const pos = await this.trading?.positions?.().catch(() => null);
    if (!pos) return [];
    const ids: number[] = [], lots: bigint[] = [];
    for (const m of this.dep.markets) {
      const K = MARKETS.find((x) => x.id === m.id)?.K;
      if (!K) continue;
      ids.push(m.asset);
      lots.push(BigInt(Math.round((pos[m.coin] ?? 0) * Number(K))));
    }
    await this.write(this.dep.core, KCORE, "feedPositions", [ids, lots]);
    const checked: number[] = [];
    for (const m of this.dep.markets) {
      try {
        await this.pub.simulateContract({ address: this.dep.pool, abi: POOL as never, functionName: "reconcile", args: [m.id] as never, account: this.wallet.account! });
      } catch {
        continue; // a batch is out: check next time
      }
      await this.write(this.dep.pool, POOL, "reconcile", [m.id]);
      checked.push(m.id);
    }
    return checked;
  }

  /** keeper mode: every order the pool asked for and Hyperliquid hasn't answered, placed and reported. */
  async orders(): Promise<TickReport["orders"]> {
    const hl = this.trading;
    if (!hl) return [];
    const head = await this.pub.getBlockNumber();
    const logs = (await this.pub.getContractEvents({ address: this.dep.core, abi: KCORE as never, eventName: "OrderIntent", fromBlock: this.intentsTo + 1n, toBlock: head })) as unknown as {
      args: { cloid: bigint; asset: number; isBuy: boolean; lots: bigint; limitPx: bigint };
    }[];
    const done: TickReport["orders"] = [];
    for (const { args: o } of logs) {
      if (!(await this.read<boolean>(this.dep.core, KCORE, "open", [o.cloid]))) {
        // Expired by the pool before we answered: never place it now, but if it did go out (we placed it, then
        // stalled), report what filled, so the pool books it as the house's and the account stays matched.
        if (await this.read<boolean>(this.dep.core, KCORE, "expired", [o.cloid])) {
          const known = await hl.fillOf(hlCloid(this.dep.pool, o.cloid));
          if (known && known.size > 0) {
            const K = await this.lotsPerCoin(Number(o.cloid >> 56n));
            let lots = BigInt(Math.floor(known.size * Number(K) + 1e-9));
            if (lots > o.lots) lots = o.lots;
            await this.write(this.dep.core, KCORE, "report", [o.cloid, lots, BigInt(Math.round(known.px * 1e6))]);
            done.push({ cloid: o.cloid.toString(), lots: lots.toString(), px: String(Math.round(known.px * 1e6)) });
          }
        }
        continue;
      }
      const market = Number(o.cloid >> 56n);
      const K = await this.lotsPerCoin(market);
      const fill = await hl.place({ asset: o.asset, isBuy: o.isBuy, coins: Number(o.lots) / Number(K), limitPx: Number(o.limitPx) / 1e6, cloid: hlCloid(this.dep.pool, o.cloid) });
      // Never report more than was asked, nor a fraction of a lot.
      let lots = BigInt(Math.floor(fill.size * Number(K) + 1e-9));
      if (lots > o.lots) lots = o.lots;
      const px = lots > 0n ? BigInt(Math.round(fill.px * 1e6)) : 0n;
      await this.write(this.dep.core, KCORE, "report", [o.cloid, lots, px]);
      done.push({ cloid: o.cloid.toString(), lots: lots.toString(), px: px.toString() });
    }
    this.intentsTo = head;
    return done;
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
    const state = new Map<number, { mark: bigint; fLong: bigint; fShort: bigint; w: bigint } | null>();
    const coreAbi = this.dep.coreKind === "paper" ? MOCK : KCORE;
    for (const key of this.cells) {
      const c = await this.read<readonly [bigint, number, number, boolean, bigint, bigint]>(this.dep.pool, POOL, "cells", [key]);
      const [lots, , market, long, stopCell, tpCell] = c;
      if (lots === 0n) continue;
      if (!state.has(market)) {
        const m = await this.read<readonly unknown[]>(this.dep.pool, POOL, "markets", [market]);
        const asset = m[2] as number;
        try {
          const [mark, coreFunding] = await Promise.all([
            this.read<bigint>(this.dep.core, coreAbi, "markPx", [asset]),
            this.read<bigint>(this.dep.core, coreAbi, "cumulativeFunding", [asset]),
          ]);
          const d = coreFunding - (m[14] as bigint); // funding the pool hasn't taken in yet: fire() pokes it first
          state.set(market, { mark, fLong: (m[12] as bigint) + d, fShort: (m[13] as bigint) - d, w: m[8] as bigint });
        } catch {
          state.set(market, null); // no fresh mark: nothing fires until there is one
        }
      }
      const s = state.get(market);
      if (!s) continue;
      const byStop = long ? s.mark <= stopCell * s.w + s.fLong : s.mark >= stopCell * s.w - s.fShort;
      const byTp = long ? tpCell !== TP_NONE_LONG && s.mark >= tpCell * s.w : tpCell !== TP_NONE_SHORT && s.mark <= tpCell * s.w;
      if (byStop || byTp) out.push({ cell: key, byStop });
    }
    return out;
  }

  async tick(): Promise<TickReport> {
    const fed = await this.feed();
    // Hyperliquid unreachable must not stop the rest: fires, expiries and flushes go on (a batch it never answers is
    // expired after BATCH_TIMEOUT, and its orders taken back).
    const orders = await this.orders().catch(() => [] as TickReport["orders"]);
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
    let sent = fired.length > 0;
    const now = (await this.pub.getBlock({ blockTag: "latest" })).timestamp;
    for (const m of this.dep.markets) {
      let [opens, closes, house, inFlight] = await this.read<readonly [bigint, bigint, bigint, boolean]>(this.dep.pool, POOL, "pending", [m.id]);
      if (inFlight) {
        // A batch Hyperliquid never answered (a lost report): expire it so the market moves on.
        const since = await this.read<bigint>(this.dep.pool, POOL, "inFlightSince", [m.id]);
        if (since > 0n && now >= since + BATCH_TIMEOUT) {
          try {
            await this.write(this.dep.pool, POOL, "expireBatch", [m.id]);
            inFlight = false;
            [opens, closes, house] = await this.read<readonly [bigint, bigint, bigint, boolean]>(this.dep.pool, POOL, "pending", [m.id]);
          } catch {
            // Someone else expired it, or the answer just came.
          }
        }
      }
      if (!inFlight && opens + closes > 0n) {
        try {
          await this.write(this.dep.pool, POOL, "flush", [m.id]);
          flushed.push(m.id);
          sent = true;
        } catch {
          // A stale mark, most likely: the next feed fixes it.
        }
      }
      // The house's position, with no order out (or one unanswered for too long): send it again.
      const [active, , sentAt] = await this.read<readonly [boolean, bigint, bigint]>(this.dep.pool, POOL, "houseOrders", [m.id]);
      if (house > 0n || (active && now >= sentAt + BATCH_TIMEOUT)) {
        try {
          await this.write(this.dep.pool, POOL, "unwindHouse", [m.id]);
          sent = true;
        } catch {
          // No fresh mark yet: the next tick tries again.
        }
      }
    }
    // Orders just asked for (fires, flushes, the house) go out now, not a tick later.
    if (sent) orders.push(...(await this.orders().catch(() => [] as TickReport["orders"])));
    return { fed, orders, fired, flushed };
  }
}
