/**
 * Price and funding history from Binance's public archive (data.binance.vision), cached under data/ (git-ignored).
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const ROOT = join(import.meta.dirname, "..");
export const DATA = join(ROOT, "data");
const BASE = "https://data.binance.vision/data";

export interface Coin {
  coin: string;
  symbol: string;
  from: string;
  /** Binance has a spot market for it (1-second spot candles); otherwise 1-second candles come from perp trades. */
  spot: boolean;
}

export const COINS: Coin[] = [
  { coin: "BTC", symbol: "BTCUSDT", from: "2020-01", spot: true },
  { coin: "ETH", symbol: "ETHUSDT", from: "2020-01", spot: true },
  { coin: "SOL", symbol: "SOLUSDT", from: "2020-09", spot: true },
  { coin: "HYPE", symbol: "HYPEUSDT", from: "2025-05", spot: false },
];
export const UNTIL = "2026-10"; // the last full month in the archive

export interface Candle {
  t: number; // ms
  o: number;
  h: number;
  l: number;
  c: number;
}

export async function download(url: string, file: string): Promise<boolean> {
  if (existsSync(file)) return true;
  if (existsSync(file + ".missing")) return false;
  mkdirSync(dirname(file), { recursive: true });
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const res = await fetch(url);
      if (res.status === 404) {
        writeFileSync(file + ".missing", "");
        return false;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      writeFileSync(file, Buffer.from(await res.arrayBuffer()));
      return true;
    } catch (e) {
      if (attempt === 3) throw new Error(`${url}: ${(e as Error).message}`);
      await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
    }
  }
  return false;
}

function rows(zip: string): string[][] {
  const csv = execFileSync("unzip", ["-p", zip], { maxBuffer: 2 ** 31 }).toString();
  const out: string[][] = [];
  for (const line of csv.split("\n")) {
    if (!line || line.charCodeAt(0) < 48 || line.charCodeAt(0) > 57) continue; // header or blank
    out.push(line.split(","));
  }
  return out;
}

const ms = (t: number) => (t > 1e14 ? Math.floor(t / 1000) : t); // microseconds (2025 onward) to milliseconds

/** A Binance kline zip: open_time, open, high, low, close, ... */
export function readKlines(zip: string): Candle[] {
  const out = rows(zip).map((f) => ({ t: ms(Number(f[0])), o: Number(f[1]), h: Number(f[2]), l: Number(f[3]), c: Number(f[4]) }));
  return out.sort((a, b) => a.t - b.t);
}

/** 1-second candles built from a Binance aggTrades zip: id, price, quantity, first, last, time, buyer_is_maker. */
export function secondsFromTrades(zip: string): Candle[] {
  const bySecond = new Map<number, Candle>();
  for (const f of rows(zip)) {
    const px = Number(f[1]);
    const t = ms(Number(f[5]));
    const s = Math.floor(t / 1000) * 1000;
    const c = bySecond.get(s);
    if (!c) bySecond.set(s, { t: s, o: px, h: px, l: px, c: px });
    else {
      if (px > c.h) c.h = px;
      if (px < c.l) c.l = px;
      c.c = px; // trades arrive in id order, so the last one seen closes the second
    }
  }
  return [...bySecond.values()].sort((a, b) => a.t - b.t);
}

export function months(from: string, until: string): string[] {
  const out: string[] = [];
  let [y, m] = from.split("-").map(Number) as [number, number];
  const [uy, um] = until.split("-").map(Number) as [number, number];
  while (y < uy || (y === uy && m <= um)) {
    out.push(`${y}-${String(m).padStart(2, "0")}`);
    if (++m > 12) { m = 1; y++; }
  }
  return out;
}

export const day = (t: number) => new Date(t).toISOString().slice(0, 10);

/** Every 1-minute perp candle of a coin over [from, until], downloaded on first use. */
export async function minuteCandles(c: Coin, from = c.from, until = UNTIL, onProgress?: (done: number, all: number) => void): Promise<Candle[]> {
  const list = months(from < c.from ? c.from : from, until);
  const out: Candle[] = [];
  for (let i = 0; i < list.length; i += 6) {
    const batch = list.slice(i, i + 6);
    const files = await Promise.all(batch.map(async (mo) => {
      const file = join(DATA, "raw", "um-1m", c.symbol, `${c.symbol}-1m-${mo}.zip`);
      const ok = await download(`${BASE}/futures/um/monthly/klines/${c.symbol}/1m/${c.symbol}-1m-${mo}.zip`, file);
      return ok ? file : null;
    }));
    for (const f of files) if (f) out.push(...readKlines(f));
    onProgress?.(Math.min(i + 6, list.length), list.length);
  }
  return out.sort((a, b) => a.t - b.t);
}

/** 1-second candles for one day: spot candles where Binance has a spot market, else built from perp trades. */
export async function secondCandles(c: Coin, date: string): Promise<Candle[] | null> {
  if (c.spot) {
    const file = join(DATA, "raw", "spot-1s", c.symbol, `${c.symbol}-1s-${date}.zip`);
    if (!(await download(`${BASE}/spot/daily/klines/${c.symbol}/1s/${c.symbol}-1s-${date}.zip`, file))) return null;
    return readKlines(file);
  }
  const file = join(DATA, "raw", "um-aggTrades", c.symbol, `${c.symbol}-aggTrades-${date}.zip`);
  if (!(await download(`${BASE}/futures/um/daily/aggTrades/${c.symbol}/${c.symbol}-aggTrades-${date}.zip`, file))) return null;
  return secondsFromTrades(file);
}

/** 1-second candles for one day only if they're already downloaded (the gap run fetches each coin's worst days). */
export function cachedSecondCandles(c: Coin, date: string): Candle[] | null {
  const file = c.spot
    ? join(DATA, "raw", "spot-1s", c.symbol, `${c.symbol}-1s-${date}.zip`)
    : join(DATA, "raw", "um-aggTrades", c.symbol, `${c.symbol}-aggTrades-${date}.zip`);
  if (!existsSync(file)) return null;
  return c.spot ? readKlines(file) : secondsFromTrades(file);
}

export interface FundingPoint {
  t: number; // ms
  rate: number; // per interval, as a share of notional; above zero, longs pay shorts
}

/** Binance's perp funding history of a coin over [from, until]. */
export async function funding(c: Coin, from = c.from, until = UNTIL): Promise<FundingPoint[]> {
  const out: FundingPoint[] = [];
  for (const mo of months(from < c.from ? c.from : from, until)) {
    const file = join(DATA, "raw", "um-funding", c.symbol, `${c.symbol}-fundingRate-${mo}.zip`);
    if (!(await download(`${BASE}/futures/um/monthly/fundingRate/${c.symbol}/${c.symbol}-fundingRate-${mo}.zip`, file))) continue;
    for (const f of rows(file)) out.push({ t: ms(Number(f[0])), rate: Number(f[2]) });
  }
  return out.sort((a, b) => a.t - b.t);
}
