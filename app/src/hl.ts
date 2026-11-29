/**
 * Hyperliquid's market data, straight from its public API and WebSocket: the same feed its own trading page uses.
 * Read-only; nothing here touches an account.
 */
import { useEffect, useRef, useState } from "react";

let INFO = "https://api.hyperliquid.xyz/info";
let WS = "wss://api.hyperliquid.xyz/ws";
export let NETWORK: "mainnet" | "testnet" = "mainnet";

/** Which Hyperliquid the page reads: the one the deployment trades on. Set once, before anything subscribes. */
export function setNetwork(n: "mainnet" | "testnet") {
  NETWORK = n;
  const host = n === "testnet" ? "api.hyperliquid-testnet.xyz" : "api.hyperliquid.xyz";
  INFO = `https://${host}/info`;
  WS = `wss://${host}/ws`;
}

export interface Ctx {
  markPx: number;
  oraclePx: number;
  prevDayPx: number;
  dayNtlVlm: number;
  openInterest: number; // in coins
  funding: number; // per hour
}
export interface Level { px: number; sz: number; }
export interface Trade { px: number; sz: number; side: "B" | "A"; time: number; }
export interface Candle { t: number; o: number; h: number; l: number; c: number; v: number; }

async function info<T>(body: object): Promise<T> {
  const r = await fetch(INFO, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`Hyperliquid: HTTP ${r.status}`);
  return r.json() as Promise<T>;
}

type RawCtx = { markPx: string; oraclePx: string; prevDayPx: string; dayNtlVlm: string; openInterest: string; funding: string };
const ctxOf = (c: RawCtx): Ctx => ({
  markPx: +c.markPx, oraclePx: +c.oraclePx, prevDayPx: +c.prevDayPx, dayNtlVlm: +c.dayNtlVlm, openInterest: +c.openInterest, funding: +c.funding,
});

/** Every coin's context, for the market list. */
export async function allCtx(): Promise<Record<string, Ctx>> {
  const [meta, ctxs] = await info<[{ universe: { name: string }[] }, RawCtx[]]>({ type: "metaAndAssetCtxs" });
  const out: Record<string, Ctx> = {};
  meta.universe.forEach((u, i) => { out[u.name] = ctxOf(ctxs[i]!); });
  return out;
}

export const INTERVALS = { "5m": 300_000, "15m": 900_000, "1h": 3_600_000, "4h": 14_400_000, "1d": 86_400_000 } as const;
export type Interval = keyof typeof INTERVALS;

export async function candles(coin: string, interval: Interval): Promise<Candle[]> {
  const end = Date.now();
  const raw = await info<{ t: number; o: string; h: string; l: string; c: string; v: string }[]>({
    type: "candleSnapshot", req: { coin, interval, startTime: end - INTERVALS[interval] * 400, endTime: end },
  });
  return raw.map((k) => ({ t: k.t, o: +k.o, h: +k.h, l: +k.l, c: +k.c, v: +k.v }));
}

/** One shared WebSocket, reconnecting with growing waits, resubscribing what's wanted. */
class Feed {
  private ws: WebSocket | null = null;
  private subs = new Map<string, { sub: object; handlers: Set<(d: unknown) => void> }>();
  private wait = 1000;

  private key(sub: object) { return JSON.stringify(sub); }

  subscribe(sub: object, handler: (data: unknown) => void): () => void {
    const k = this.key(sub);
    let e = this.subs.get(k);
    if (!e) {
      e = { sub, handlers: new Set() };
      this.subs.set(k, e);
      this.send({ method: "subscribe", subscription: sub });
    }
    e.handlers.add(handler);
    this.open();
    return () => {
      const s = this.subs.get(k);
      if (!s) return;
      s.handlers.delete(handler);
      if (!s.handlers.size) {
        this.subs.delete(k);
        this.send({ method: "unsubscribe", subscription: sub });
      }
    };
  }

  private send(msg: object) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  private open() {
    if (this.ws) return;
    const ws = new WebSocket(WS);
    this.ws = ws;
    ws.onopen = () => {
      this.wait = 1000;
      for (const { sub } of this.subs.values()) ws.send(JSON.stringify({ method: "subscribe", subscription: sub }));
    };
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data as string) as { channel: string; data: unknown };
      for (const { sub, handlers } of this.subs.values()) {
        if ((sub as { type: string }).type !== msg.channel) continue;
        for (const h of handlers) h(msg.data);
      }
    };
    ws.onclose = () => {
      this.ws = null;
      if (this.subs.size) setTimeout(() => this.open(), (this.wait = Math.min(this.wait * 2, 30_000)));
    };
  }
}

export const feed = new Feed();

/** The selected coin's live context, book and trades. */
export function useMarket(coin: string) {
  const [ctx, setCtx] = useState<Ctx | null>(null);
  const [book, setBook] = useState<{ bids: Level[]; asks: Level[] } | null>(null);
  const [trades, setTrades] = useState<Trade[]>([]);
  useEffect(() => {
    setCtx(null); setBook(null); setTrades([]);
    let live = true;
    allCtx().then((all) => live && all[coin] && setCtx((c) => c ?? all[coin]!)).catch(() => {});
    const offs = [
      feed.subscribe({ type: "activeAssetCtx", coin }, (d) => {
        const x = d as { coin: string; ctx: RawCtx };
        if (x.coin === coin) setCtx(ctxOf(x.ctx));
      }),
      feed.subscribe({ type: "l2Book", coin }, (d) => {
        const x = d as { coin: string; levels: [{ px: string; sz: string }[], { px: string; sz: string }[]] };
        if (x.coin !== coin) return;
        const lv = (l: { px: string; sz: string }[]) => l.map((v) => ({ px: +v.px, sz: +v.sz }));
        setBook({ bids: lv(x.levels[0]), asks: lv(x.levels[1]) });
      }),
      feed.subscribe({ type: "trades", coin }, (d) => {
        const xs = (d as { coin: string; side: "B" | "A"; px: string; sz: string; time: number }[]).filter((t) => t.coin === coin);
        if (xs.length) setTrades((prev) => [...xs.map((t) => ({ px: +t.px, sz: +t.sz, side: t.side, time: t.time })).reverse(), ...prev].slice(0, 60));
      }),
    ];
    return () => { live = false; offs.forEach((f) => f()); };
  }, [coin]);
  return { ctx, book, trades };
}

/** Candles for the chart: a snapshot, then the live candle from the feed. */
export function useCandles(coin: string, interval: Interval, onLive: (c: Candle) => void) {
  const [data, setData] = useState<Candle[] | null>(null);
  const live = useRef(onLive);
  live.current = onLive;
  useEffect(() => {
    let on = true;
    setData(null);
    candles(coin, interval).then((c) => on && setData(c)).catch(() => on && setData([]));
    const off = feed.subscribe({ type: "candle", coin, interval }, (d) => {
      const k = d as { s: string; i: string; t: number; o: string; h: string; l: string; c: string; v: string };
      if (k.s === coin && k.i === interval) live.current({ t: k.t, o: +k.o, h: +k.h, l: +k.l, c: +k.c, v: +k.v });
    });
    return () => { on = false; off(); };
  }, [coin, interval]);
  return data;
}
