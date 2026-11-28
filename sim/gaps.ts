/**
 * How far can the price run past a stop before the stop's order fills? That sets G, the gap every safety deposit
 * must absorb (docs/SPEC.md, section 5).
 *
 * Two passes over Binance's public archive (data.binance.vision):
 *   1. Every minute of USD-M perpetual history, per coin: the worst drop and rise within 1 and 5 minutes of any
 *      minute's close. This finds the worst days.
 *   2. On each coin's worst days, 1-second spot candles: the worst drop and rise within 1, 3, 5, 10, 30 and 60 seconds.
 *      A stop that fills within a few seconds of triggering can't slip by more than this.
 *
 * Downloads are cached under data/ (git-ignored). Writes docs/SIM-GAPS.md.
 *
 * Caveats, stated in the report too: Binance's last trade price, not Hyperliquid's mark (which is smoother); and
 * spot 1-second candles stand in for the perp's on the worst days.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const DATA = join(ROOT, "data");
const BASE = "https://data.binance.vision/data";

const COINS: { coin: string; symbol: string; from: string }[] = [
  { coin: "BTC", symbol: "BTCUSDT", from: "2020-01" },
  { coin: "ETH", symbol: "ETHUSDT", from: "2020-01" },
  { coin: "SOL", symbol: "SOLUSDT", from: "2020-09" },
  { coin: "HYPE", symbol: "HYPEUSDT", from: "2025-05" },
];
const UNTIL = "2026-10"; // the last full month in the archive
const WORST_DAYS = 6;
const SECOND_WINDOWS = [1, 3, 5, 10, 30, 60];
const THRESHOLDS = [0.03, 0.05, 0.08, 0.15];

interface Candle {
  t: number; // ms
  h: number;
  l: number;
  c: number;
}

async function download(url: string, file: string): Promise<boolean> {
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

/** Reads a Binance kline zip: open_time, open, high, low, close, ... (some files start with a header row). */
function readKlines(zip: string): Candle[] {
  const csv = execFileSync("unzip", ["-p", zip], { maxBuffer: 1 << 30 }).toString();
  const out: Candle[] = [];
  for (const line of csv.split("\n")) {
    if (!line || line.charCodeAt(0) < 48 || line.charCodeAt(0) > 57) continue; // header or blank
    const f = line.split(",");
    let t = Number(f[0]);
    if (t > 1e14) t = Math.floor(t / 1000); // microseconds (2025 onward) to milliseconds
    out.push({ t, h: Number(f[2]), l: Number(f[3]), c: Number(f[4]) });
  }
  out.sort((a, b) => a.t - b.t);
  return out;
}

/**
 * For each candle i, the worst drop and rise from its close to the extreme of the candles that start within the next
 * `windowMs` (exclusive of i itself). Returns the maximum over all i, and where it happened.
 */
function worstMoves(cs: Candle[], windowMs: number) {
  let drop = 0, rise = 0, dropAt = 0, riseAt = 0;
  for (let i = 0; i < cs.length - 1; i++) {
    const ref = cs[i]!.c;
    let lo = Infinity, hi = -Infinity;
    for (let j = i + 1; j < cs.length && cs[j]!.t - cs[i]!.t <= windowMs; j++) {
      if (cs[j]!.l < lo) lo = cs[j]!.l;
      if (cs[j]!.h > hi) hi = cs[j]!.h;
    }
    if (lo === Infinity) continue;
    const d = (ref - lo) / ref, r = (hi - ref) / ref;
    if (d > drop) { drop = d; dropAt = cs[i]!.t; }
    if (r > rise) { rise = r; riseAt = cs[i]!.t; }
  }
  return { drop, rise, dropAt, riseAt };
}

function months(from: string, until: string): string[] {
  const out: string[] = [];
  let [y, m] = from.split("-").map(Number) as [number, number];
  const [uy, um] = until.split("-").map(Number) as [number, number];
  while (y < uy || (y === uy && m <= um)) {
    out.push(`${y}-${String(m).padStart(2, "0")}`);
    if (++m > 12) { m = 1; y++; }
  }
  return out;
}

const day = (t: number) => new Date(t).toISOString().slice(0, 10);
const pct = (x: number) => (x * 100).toFixed(2) + "%";

interface DayStat { date: string; drop1: number; rise1: number; drop5: number; rise5: number }

async function minutePass(c: (typeof COINS)[number]): Promise<DayStat[]> {
  const cache = join(DATA, "stats", `${c.coin}-1m-days.json`);
  if (existsSync(cache)) return JSON.parse(readFileSync(cache, "utf8"));
  const ms = months(c.from, UNTIL);
  const files: string[] = [];
  for (let i = 0; i < ms.length; i += 6) {
    const batch = ms.slice(i, i + 6);
    const got = await Promise.all(batch.map(async (mo) => {
      const file = join(DATA, "raw", "um-1m", c.symbol, `${c.symbol}-1m-${mo}.zip`);
      const ok = await download(`${BASE}/futures/um/monthly/klines/${c.symbol}/1m/${c.symbol}-1m-${mo}.zip`, file);
      return ok ? file : null;
    }));
    for (const f of got) if (f) files.push(f);
    process.stdout.write(`\r${c.coin}: ${Math.min(i + 6, ms.length)}/${ms.length} months`);
  }
  process.stdout.write("\n");
  const byDay = new Map<string, Candle[]>();
  for (const f of files) for (const k of readKlines(f)) {
    const d = day(k.t);
    let a = byDay.get(d);
    if (!a) byDay.set(d, (a = []));
    a.push(k);
  }
  const stats: DayStat[] = [];
  for (const [date, cs] of [...byDay].sort()) {
    const m1 = worstMoves(cs, 60_000), m5 = worstMoves(cs, 5 * 60_000);
    stats.push({ date, drop1: m1.drop, rise1: m1.rise, drop5: m5.drop, rise5: m5.rise });
  }
  mkdirSync(dirname(cache), { recursive: true });
  writeFileSync(cache, JSON.stringify(stats));
  return stats;
}

interface SecondStat { date: string; available: boolean; drop: number[]; rise: number[] }

async function secondPass(c: (typeof COINS)[number], date: string): Promise<SecondStat> {
  const cache = join(DATA, "stats", `${c.coin}-1s-${date}.json`);
  if (existsSync(cache)) return JSON.parse(readFileSync(cache, "utf8"));
  const file = join(DATA, "raw", "spot-1s", c.symbol, `${c.symbol}-1s-${date}.zip`);
  const ok = await download(`${BASE}/spot/daily/klines/${c.symbol}/1s/${c.symbol}-1s-${date}.zip`, file);
  const s: SecondStat = { date, available: ok, drop: [], rise: [] };
  if (ok) {
    const cs = readKlines(file);
    for (const w of SECOND_WINDOWS) {
      const m = worstMoves(cs, w * 1000);
      s.drop.push(m.drop);
      s.rise.push(m.rise);
    }
  }
  writeFileSync(cache, JSON.stringify(s));
  return s;
}

function quantile(xs: number[], q: number): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))] ?? 0;
}

async function main() {
  const lines: string[] = [];
  const out = (s = "") => lines.push(s);
  out("# Gaps past a stop: what the price history says");
  out();
  out(`Generated by \`npm run sim:gaps\` from Binance's public archive (data.binance.vision), USD-M perpetual 1-minute`);
  out(`candles to ${UNTIL}, and 1-second spot candles on each coin's ${WORST_DAYS} worst days.`);
  out();
  out("A stop triggers, then its order fills a little later. The question for G (docs/SPEC.md, section 5) is how far");
  out("the price can run in that delay. Each figure is the worst move from any candle's close to the extreme of the");
  out("candles within the window after it: the most a stop could slip, if its order filled at the worst moment of the");
  out("window.");
  out();
  out("**Caveats.** Binance's last trade, not Hyperliquid's mark price (which is a median of several sources and moves");
  out("less in a spike, so these figures are on the safe side). On the worst days, spot 1-second candles stand in for the");
  out("perp's. A missing 1-second file is marked n/a (HYPE has no Binance spot market).");

  const summary: string[] = [];
  for (const c of COINS) {
    const days = await minutePass(c);
    out();
    out(`## ${c.coin}`);
    out();
    out(`${days.length} days of 1-minute perp candles, ${days[0]?.date} to ${days.at(-1)?.date}.`);
    out();
    const worst1 = days.map((d) => Math.max(d.drop1, d.rise1));
    out("| Within | Worst day's move, median day | 99th percentile day | Worst ever | On |");
    out("|---|---|---|---|---|");
    for (const [label, key] of [["1 minute", "1"], ["5 minutes", "5"]] as const) {
      const xs = days.map((d) => Math.max(d[`drop${key}`], d[`rise${key}`]));
      const i = xs.indexOf(Math.max(...xs));
      out(`| ${label} | ${pct(quantile(xs, 0.5))} | ${pct(quantile(xs, 0.99))} | ${pct(xs[i]!)} | ${days[i]!.date} |`);
    }
    out();
    out("Days with at least one 1-minute move above each size (an upper bound for a stop's few-second slip):");
    out();
    const eras: [string, (d: DayStat) => boolean][] = [
      ["2020–2022", (d) => d.date < "2023-01-01"],
      ["2023–2026", (d) => d.date >= "2023-01-01"],
    ];
    out(`| Period | Days | ${THRESHOLDS.map((x) => `> ${pct(x)}`).join(" | ")} |`);
    out(`|---|---|${THRESHOLDS.map(() => "---").join("|")}|`);
    for (const [label, inEra] of eras) {
      const ds = days.filter(inEra);
      if (!ds.length) continue;
      const cells = THRESHOLDS.map((x) => {
        const n = ds.filter((d) => Math.max(d.drop1, d.rise1) > x).length;
        return `${n} (one per ${n ? Math.round(ds.length / n) : "–"} days)`;
      });
      out(`| ${label} | ${ds.length} | ${cells.join(" | ")} |`);
    }
    const worstDays = days
      .map((d, i) => ({ d, v: worst1[i]! }))
      .sort((a, b) => b.v - a.v)
      .slice(0, WORST_DAYS);
    out();
    out(`Worst ${WORST_DAYS} days by 1-minute move, at 1-second resolution (worst drop / worst rise within each window):`);
    out();
    out(`| Day | 1-min move | ${SECOND_WINDOWS.map((w) => `${w} s`).join(" | ")} |`);
    out(`|---|---|${SECOND_WINDOWS.map(() => "---").join("|")}|`);
    let worst5s = 0;
    for (const { d, v } of worstDays) {
      const s = await secondPass(c, d.date);
      const cells = s.available
        ? SECOND_WINDOWS.map((_, k) => `${pct(s.drop[k]!)} / ${pct(s.rise[k]!)}`)
        : SECOND_WINDOWS.map(() => "n/a");
      if (s.available) worst5s = Math.max(worst5s, s.drop[2]!, s.rise[2]!);
      out(`| ${d.date} | ${pct(v)} | ${cells.join(" | ")} |`);
    }
    const ever1 = Math.max(...worst1);
    summary.push(`| ${c.coin} | ${worst5s > 0 ? pct(worst5s) : "n/a"} | ${pct(ever1)} |`);
  }

  out();
  out("## Summary");
  out();
  out("| Coin | Worst 5-second move on its worst days | Worst 1-minute move ever |");
  out("|---|---|---|");
  for (const s of summary) out(s);
  const file = join(ROOT, "docs", "SIM-GAPS.md");
  writeFileSync(file, lines.join("\n") + "\n");
  console.log(`wrote ${file}`);
}

await main();
