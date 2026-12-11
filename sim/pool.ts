/**
 * The pool on real price history: how big must the backup fund and the Hyperliquid float be?
 * (docs/SPEC.md, sections 6 and 9.)
 *
 * Simulated traders open and close positions on each coin's real 1-minute perp candles and real funding, under the
 * rules in src/model/rules.ts: every position has a mandatory stop and a safety deposit. The simulation records
 *
 *   - the backup fund: it takes the trading fees and pays every deficit (a stop that fills worse than its deposit
 *     can pay). "Fund needed" is the deepest it ever goes below zero, starting from nothing.
 *   - the float: the pool's one Hyperliquid account holds the net of everyone's positions. It needs initial margin for
 *     that net, plus enough to absorb its losses for 24 hours, the time it takes to refill it from Elysium.
 *
 * Stops fill two ways, to bracket reality:
 *   5 s:  within 5 seconds of the price reaching the stop. On days whose 1-second candles are downloaded (every coin's
 *         worst days, from the gap run), at the worst price in those 5 seconds; on other days at the stop, or at the
 *         minute's open if it opened past it. Less 5 bps of slippage either way.
 *   slow: a full minute late. At the minute's worst price. Far harsher than a keeper that acts within seconds.
 *
 * Writes docs/SIM-POOL.md. Deterministic (seeded).
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { COINS, ROOT, cachedSecondCandles, day, funding, minuteCandles, type Candle, type Coin } from "./data.ts";
import { MARKETS, takeProfitHit, checkOpen, maxLossShareAt, minDeposit, settle, storedLevel, effectiveStop, fee, type Side, type Position, type Market } from "../src/model/rules.ts";

// The trader population. Scaled to a target open interest per coin; results are reported relative to it.
const TARGET_OI = 1_000_000; // USD of notional open on average
const MEAN_NOTIONAL = 5_000; // per position
const MEAN_HOLD_MIN = 12 * 60;
const LONG_SHARE = 0.65; // crowds lean long
const TP_SHARE = 0.5; // traders who set a take-profit
const FAST_SLIP = 0.0005;
const FILL_DELAY_MS = 5_000; // a stop's order fills within 5 s of the price reaching it
const HL_MARGIN_LEVERAGE = 10; // the float keeps the pool's account at 10x or less on its net
// How long a refill from Elysium takes. 24 h today (the canonical bridge's challenge period); Kinetiq has announced
// 1 h with the precompile upgrade. REFILL_HOURS=1 npm run sim:pool writes docs/SIM-POOL-1H.md.
const REFILL_HOURS = Number(process.env.REFILL_HOURS ?? 24);
const REFILL_MIN = REFILL_HOURS * 60;
// LADDER=1 npm run sim:pool writes docs/SIM-LADDER.md instead: the largest rise of the account's need within the time
// each refill route takes (Relay ~3 min door to door, the 1-hour bridge ~90 min, today's bridge ~25 h).
const LADDER = process.env.LADDER === "1";
const RISE_WINDOWS = [3, 90, 25 * 60];

interface Scenario { name: string; from: string; until: string; coins: string[] }
const SCENARIOS: Scenario[] = [
  { name: "Today's market, Jan 2023 to Oct 2026", from: "2023-01", until: "2026-10", coins: ["BTC", "ETH", "SOL", "HYPE"] },
  { name: "March 2020 (COVID crash)", from: "2020-03", until: "2020-03", coins: ["BTC", "ETH"] },
  { name: "May 2021 (the May 19 crash)", from: "2021-05", until: "2021-05", coins: ["BTC", "ETH", "SOL"] },
  { name: "October 2025 (the Oct 10 crash)", from: "2025-10", until: "2025-10", coins: ["BTC", "ETH", "SOL", "HYPE"] },
];

type Fill = "5 s" | "slow";

interface Open extends Position { level: number; closeAt: number }

interface Result {
  minutes: number;
  avgOi: number;
  opened: number;
  stopped: number;
  tookProfit: number;
  deficits: number;
  deficitUsd: number;
  worstDeficit: number;
  fees: number;
  fundNeeded: number;
  worstDay: number;
  secondDays: number;
  floatNeeded: number;
  /** The largest rise of the account's need (margin on the net, less its PnL) within each window, in minutes. */
  rises: Record<number, number>;
  traderPnl: number;
}

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function poisson(r: () => number, mean: number): number {
  let n = 0, p = Math.exp(-mean), s = p;
  const u = r();
  while (u > s) { n++; p *= mean / n; s += p; }
  return n;
}

/** A new position at `price`: random side, leverage, size and stop, valid under the rules. */
function newPosition(m: Market, r: () => number, price: number, minute: number, fLong: number, fShort: number): Open {
  const side: Side = r() < LONG_SHARE ? 1 : -1;
  const n = MEAN_NOTIONAL * Math.exp((r() - 0.5) * 2); // roughly 0.37x to 2.7x the mean
  const size = n / price;
  const leverage = 1 + r() * (m.maxLeverage - 1);
  let deposit = n / leverage;
  // Stop somewhere between 30% and 100% of the farthest the rules allow at this leverage.
  const room = Math.max(0, maxLossShareAt(m, leverage) * deposit - fee(m, size, price));
  const dist = (room / n) * (0.3 + 0.7 * r());
  const stop = side === 1 ? price * (1 - dist) : price * (1 + dist);
  // Half the traders set a take-profit, one to three times as far as their stop.
  const tpDist = dist * (1 + 2 * r());
  const takeProfit = r() < TP_SHARE ? (side === 1 ? price * (1 + tpDist) : price * (1 - tpDist)) : undefined;
  const req = { side, size, entry: price, stop, takeProfit };
  if (!checkOpen(m, { ...req, deposit }).ok) deposit = minDeposit(m, req) * 1.000001;
  const f = side === 1 ? fLong : fShort;
  const hold = -Math.log(1 - r()) * MEAN_HOLD_MIN;
  return { ...req, deposit, fundingAtOpen: f, level: storedLevel(side, stop, f), closeAt: minute + Math.max(1, Math.round(hold)) };
}

interface SecondsIndex {
  days: number;
  /**
   * The worst price within 5 s after the first second of minute `minuteT` that reaches `stop`, or null if there is no
   * 1-second data for that day, or no second of that minute reaches it.
   */
  worstAfterTouch(minuteT: number, side: Side, stop: number): number | null;
}

const noSeconds: SecondsIndex = { days: 0, worstAfterTouch: () => null };

/** Every day of `candles` whose 1-second candles are already downloaded. */
function secondsIndex(c: Coin, candles: Candle[]): SecondsIndex {
  const byDay = new Map<string, Candle[]>();
  for (const d of new Set(candles.map((k) => day(k.t)))) {
    const cs = cachedSecondCandles(c, d);
    if (cs?.length) byDay.set(d, cs);
  }
  return {
    days: byDay.size,
    worstAfterTouch(minuteT, side, stop) {
      const cs = byDay.get(day(minuteT));
      if (!cs) return null;
      let lo = 0, hi = cs.length;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (cs[mid]!.t < minuteT) lo = mid + 1; else hi = mid; }
      for (let i = lo; i < cs.length && cs[i]!.t < minuteT + 60_000; i++) {
        const touched = side === 1 ? cs[i]!.l <= stop : cs[i]!.h >= stop;
        if (!touched) continue;
        let worst = side === 1 ? cs[i]!.l : cs[i]!.h;
        for (let j = i + 1; j < cs.length && cs[j]!.t - cs[i]!.t <= FILL_DELAY_MS; j++) {
          worst = side === 1 ? Math.min(worst, cs[j]!.l) : Math.max(worst, cs[j]!.h);
        }
        return worst;
      }
      return null;
    },
  };
}

async function run(c: Coin, s: Scenario, mode: Fill, seed: number): Promise<Result> {
  const m = MARKETS[c.coin]!;
  const candles = await minuteCandles(c, s.from, s.until);
  const fund = await funding(c, s.from, s.until);
  const seconds = mode === "slow" ? noSeconds : secondsIndex(c, candles);
  const r = rng(seed);
  const rate = TARGET_OI / (MEAN_NOTIONAL * MEAN_HOLD_MIN); // new positions per minute
  const open: Open[] = [];
  let fLong = 0, fShort = 0, fi = 0;
  let fundBal = 0, fundMin = 0, opened = 0, stopped = 0, tookProfit = 0, deficits = 0, deficitUsd = 0, worstDeficit = 0, fees = 0, traderPnl = 0;
  let oiSum = 0;
  // The pool's Hyperliquid account: its net position, and its running PnL, to size the float.
  let hlPnl = 0;
  const hlHistory: number[] = [];
  const peaks: number[] = [];
  let floatNeeded = 0;
  // For the funding ladder: need(t) = margin on the net − the account's PnL. Its largest rise within W minutes is what
  // the float's headroom must cover while a refill taking W minutes is on its way. A monotonic deque per window keeps
  // the window's minimum.
  const need: number[] = [];
  const rises: Record<number, number> = Object.fromEntries(RISE_WINDOWS.map((w) => [w, 0]));
  const lows: Record<number, number[]> = Object.fromEntries(RISE_WINDOWS.map((w) => [w, []]));
  let netSize = 0;
  let curDay = "";
  const dayDeficit = new Map<string, number>();

  const close = (p: Open, price: number) => {
    const st = settle(m, p, price, p.side === 1 ? fLong : fShort);
    fees += st.fee;
    fundBal += st.fee - st.deficit;
    traderPnl += st.payout - p.deposit;
    if (st.deficit > 0) {
      dayDeficit.set(curDay, (dayDeficit.get(curDay) ?? 0) + st.deficit);
      deficits++;
      deficitUsd += st.deficit;
      worstDeficit = Math.max(worstDeficit, st.deficit);
    }
    netSize -= p.side * p.size;
  };

  for (let i = 0; i < candles.length; i++) {
    const k = candles[i]!;
    curDay = day(k.t);
    // Funding: each point charges longs (and pays shorts) rate x price per coin.
    while (fi < fund.length && fund[fi]!.t <= k.t) {
      const f = fund[fi++]!.rate * k.o;
      fLong += f;
      fShort -= f;
      hlPnl -= netSize * f; // Hyperliquid charges the pool's account on its net
    }
    if (i > 0) hlPnl += netSize * (k.c - candles[i - 1]!.c);

    // Stops, then scheduled closes.
    for (let j = open.length - 1; j >= 0; j--) {
      const p = open[j]!;
      const stop = effectiveStop(p.side, p.level, p.side === 1 ? fLong : fShort);
      const hit = p.side === 1 ? k.l <= stop : k.h >= stop;
      if (hit) {
        let px: number;
        if (mode === "slow") px = p.side === 1 ? k.l : k.h;
        else {
          // At the stop (or the open, if the minute opened past it), unless 1-second data shows worse within 5 s.
          px = p.side === 1 ? Math.min(stop, k.o) : Math.max(stop, k.o);
          const w = seconds.worstAfterTouch(k.t, p.side, stop);
          if (w !== null) px = p.side === 1 ? Math.min(px, w) : Math.max(px, w);
          px *= 1 - p.side * FAST_SLIP;
        }
        close(p, px);
        stopped++;
        open.splice(j, 1);
      } else if (p.takeProfit !== undefined && takeProfitHit(p.side, p.takeProfit, p.side === 1 ? k.h : k.l)) {
        // At the take-profit, or at the open if the minute opened past it (a gap in the trader's favour).
        const px = p.side === 1 ? Math.max(p.takeProfit, k.o) : Math.min(p.takeProfit, k.o);
        close(p, px * (1 - p.side * FAST_SLIP));
        tookProfit++;
        open.splice(j, 1);
      } else if (i >= p.closeAt) {
        close(p, k.c);
        open.splice(j, 1);
      }
    }
    // New positions at this minute's close.
    for (let n = poisson(r, rate); n > 0; n--) {
      const p = newPosition(m, r, k.c, i, fLong, fShort);
      const f = fee(m, p.size, p.entry);
      fees += f;
      fundBal += f;
      open.push(p);
      opened++;
      netSize += p.side * p.size;
    }
    fundMin = Math.min(fundMin, fundBal);

    let oi = 0;
    for (const p of open) oi += p.size * k.c;
    oiSum += oi;

    // The float must cover initial margin on the net, plus the account's fall from its highest point in the last REFILL_HOURS
    // (a refill sent at that peak lands only now). A monotonic deque keeps the window's maximum.
    hlHistory.push(hlPnl);
    while (peaks.length && hlHistory[peaks.at(-1)!]! <= hlPnl) peaks.pop();
    peaks.push(i);
    while (peaks[0]! < i - REFILL_MIN) peaks.shift();
    const worstWindow = Math.max(0, hlHistory[peaks[0]!]! - hlPnl);
    floatNeeded = Math.max(floatNeeded, (Math.abs(netSize) * k.c) / HL_MARGIN_LEVERAGE + worstWindow);
    const n = (Math.abs(netSize) * k.c) / HL_MARGIN_LEVERAGE - hlPnl;
    need.push(n);
    for (const w of RISE_WINDOWS) {
      const q = lows[w]!;
      while (q.length && need[q.at(-1)!]! >= n) q.pop();
      q.push(i);
      while (q[0]! < i - w) q.shift();
      rises[w] = Math.max(rises[w]!, n - need[q[0]!]!);
    }
  }
  for (const p of open) close(p, candles.at(-1)!.c);
  fundMin = Math.min(fundMin, fundBal);
  return {
    minutes: candles.length,
    avgOi: oiSum / candles.length,
    opened, stopped, tookProfit, deficits, deficitUsd, worstDeficit, fees,
    fundNeeded: -fundMin,
    worstDay: Math.max(0, ...dayDeficit.values()),
    secondDays: seconds.days,
    floatNeeded,
    rises,
    traderPnl,
  };
}

const usd = (x: number) => "$" + Math.round(x).toLocaleString("en-US");
const pctOf = (x: number, of: number) => ((x / of) * 100).toFixed(2) + "%";

async function main() {
  const lines: string[] = [];
  const out = (s = "") => lines.push(s);
  out("# The pool on real price history");
  out();
  out("Generated by `npm run sim:pool`. Simulated traders on each coin's real Binance 1-minute perp candles and real");
  out("funding, under the rules in src/model/rules.ts (mandatory stop, safety deposit, the market's leverage cap and G).");
  out();
  out(`**Population:** about ${usd(TARGET_OI)} of positions open on average per coin, ${usd(MEAN_NOTIONAL)} each on average,`);
  out(`held about ${MEAN_HOLD_MIN / 60} hours unless stopped, ${LONG_SHARE * 100}% long. Leverage uniform up to the cap (10x at`);
  out("most); stops between 30% and 100% of the farthest the rules allow; half set a take-profit one to three times as far");
  out("as their stop. Fees 0.05% a side, all to the backup fund.");
  out();
  out("**Fills:** *5 s* is a stop filled within 5 seconds of the price reaching it: on days with 1-second data (each coin's");
  out("worst days, from the gap run; counted in the table) at the worst price in those 5 seconds, on other days at the stop");
  out("or the minute's open. *slow* is a stop filled a whole minute late, at that minute's worst price. Both less 0.05%.");
  out("A keeper that acts within seconds is close to *5 s*; *slow* is a deliberately harsh bound.");
  out();
  out("**Backup fund needed:** the deepest the fund goes below zero, starting empty, after taking the fees and paying");
  out("every deficit. Over a long run the fees build up a cushion, so **worst day** also shows the deficits of the single");
  out("worst day alone: the fund must hold at least that at any time. **Float needed:** what the pool's Hyperliquid account must hold: margin at 10x on the net of");
  out(`everyone's positions, plus its worst fall within any ${REFILL_HOURS} hour${REFILL_HOURS === 1 ? "" : "s"}, the time a refill from Elysium takes.`);
  out();
  out("All amounts are relative to the average open interest, so they scale: at $10M open, multiply by 10.");

  const ladder: string[] = [
    "# The funding ladder: how fast the float can drain",
    "",
    "Generated by `LADDER=1 npm run sim:pool`, on the same traders and real history as [SIM-POOL.md](SIM-POOL.md) (stops",
    "filled within 5 s). The account's **need** is margin at 10x on the net of everyone's positions, less the PnL the",
    "account has made since the start. Each column is the largest rise of that need within the time a refill route takes",
    "door to door: what the float must have spare when the refill is sent, so that nothing is refused before it lands.",
    "All relative to the average open interest.",
    "",
    "| Period | Coin | Within 3 min (Relay) | Within 90 min (1-hour bridge) | Within 25 h (today's bridge) |",
    "|---|---|---|---|---|",
  ];
  let seed = 1;
  for (const s of SCENARIOS) {
    out();
    out(`## ${s.name}`);
    out();
    out("| Coin | Fill | Days with 1-s data | Positions | Stopped | Took profit | With a deficit | Deficits, total | Worst day | Fees to the fund | Fund needed | Float needed |");
    out("|---|---|---|---|---|---|---|---|---|---|---|---|");
    for (const id of s.coins) {
      const c = COINS.find((x) => x.coin === id)!;
      for (const mode of (LADDER ? ["5 s"] : ["5 s", "slow"]) as Fill[]) {
        const res = await run(c, s, mode, seed);
        if (LADDER) ladder.push(`| ${s.name} | ${id} | ${pctOf(res.rises[3]!, res.avgOi)} | ${pctOf(res.rises[90]!, res.avgOi)} | ${pctOf(res.rises[1500]!, res.avgOi)} |`);
        const oi = res.avgOi;
        out(`| ${id} | ${mode} | ${mode === "slow" ? "–" : res.secondDays} | ${res.opened.toLocaleString("en-US")} | ${pctOf(res.stopped, res.opened)} | ${pctOf(res.tookProfit, res.opened)} | ${res.deficits} | ${pctOf(res.deficitUsd, oi)} | ${pctOf(res.worstDay, oi)} | ${pctOf(res.fees, oi)} | **${pctOf(res.fundNeeded, oi)}** | **${pctOf(res.floatNeeded, oi)}** |`);
        process.stdout.write(`${s.name} ${id} ${mode} done\n`);
      }
      seed++; // the same traders for both fills, new ones per coin
    }
  }
  if (LADDER) {
    const lf = join(ROOT, "docs", "SIM-LADDER.md");
    writeFileSync(lf, ladder.join("\n") + "\n");
    console.log(`wrote ${lf}`);
    return;
  }
  const file = join(ROOT, "docs", REFILL_HOURS === 24 ? "SIM-POOL.md" : `SIM-POOL-${REFILL_HOURS}H.md`);
  writeFileSync(file, lines.join("\n") + "\n");
  console.log(`wrote ${file}`);
}

await main();
