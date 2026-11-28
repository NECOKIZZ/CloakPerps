import { test } from "node:test";
import assert from "node:assert/strict";
import {
  MARKETS,
  checkOpen,
  minDeposit,
  maxLossShareAt,
  storedLevel,
  effectiveStop,
  stopHit,
  settle,
  roundStop,
  roundTakeProfit,
  takeProfitHit,
  lossAtStop,
  type Side,
} from "../src/model/rules.ts";

const BTC = MARKETS.BTC!;

test("the stop rule matches the spec's table (BTC, G = 5%)", () => {
  assert.equal(maxLossShareAt(BTC, 2), 0.8);
  assert.ok(Math.abs(maxLossShareAt(BTC, 5) - 0.75) < 1e-12);
  assert.ok(Math.abs(maxLossShareAt(BTC, 10) - 0.5) < 1e-12);
});

test("no market opens above 10x", () => {
  for (const m of Object.values(MARKETS)) {
    const r = { side: 1 as Side, size: 1, entry: 100, stop: 99.9 };
    assert.equal(checkOpen(m, { ...r, deposit: 100 / 10.5 }).ok, false, m.symbol);
    assert.ok(100 / minDeposit(m, r) <= 10 + 1e-9, m.symbol);
  }
});

test("a take-profit must be on the winning side, and rounds toward the entry", () => {
  const base = { side: 1 as Side, size: 1, entry: 60000, stop: 58000, deposit: 6000 };
  assert.equal(checkOpen(BTC, { ...base, takeProfit: 63000 }).ok, true);
  assert.equal(checkOpen(BTC, { ...base, takeProfit: 59000 }).ok, false);
  assert.equal(checkOpen(BTC, { ...base, side: -1, stop: 62000, takeProfit: 61000 }).ok, false);
  assert.ok(roundTakeProfit(BTC, 1, 63000) <= 63000 && roundTakeProfit(BTC, -1, 57000) >= 57000);
  assert.equal(takeProfitHit(1, 63000, 63000), true);
  assert.equal(takeProfitHit(-1, 57000, 57001), false);
});

test("minDeposit is exactly the smallest valid deposit", () => {
  const rnd = mulberry32(1);
  for (let i = 0; i < 5000; i++) {
    const side: Side = rnd() < 0.5 ? 1 : -1;
    const entry = 1000 + rnd() * 99000;
    const size = 0.001 + rnd() * 5;
    const dist = 0.002 + rnd() * 0.2;
    const stop = side === 1 ? entry * (1 - dist) : entry * (1 + dist);
    const r = { side, size, entry, stop };
    const d = minDeposit(BTC, r);
    const lev = (size * entry) / d;
    if (lev > BTC.maxLeverage + 1e-9) assert.fail("minDeposit above the leverage cap");
    assert.equal(checkOpen(BTC, { ...r, deposit: d * (1 + 1e-9) }).ok, true, `valid at minDeposit (case ${i})`);
    assert.equal(checkOpen(BTC, { ...r, deposit: d * (1 - 1e-6) }).ok, false, `invalid just below (case ${i})`);
  }
});

test("a stop on the winning side, or too much leverage, is refused", () => {
  assert.equal(checkOpen(BTC, { side: 1, size: 1, entry: 60000, stop: 61000, deposit: 10000 }).ok, false);
  assert.equal(checkOpen(BTC, { side: -1, size: 1, entry: 60000, stop: 59000, deposit: 10000 }).ok, false);
  assert.equal(checkOpen(BTC, { side: 1, size: 1, entry: 60000, stop: 59900, deposit: 4000 }).ok, false); // 15x
});

test("the spec's worked example: $10k long at $60k, stop 8% down", () => {
  const r = { side: 1 as Side, size: 10000 / 60000, entry: 60000, stop: 55200 };
  assert.ok(Math.abs(lossAtStop(r) - 800) < 1e-9);
  const d = minDeposit(BTC, r);
  // 800 loss + 0.46 fee, plus a 5% gap on $10k = 500: about $1,300.46
  assert.ok(Math.abs(d - (800 + (10000 / 60000) * 55200 * 5e-4 + 500)) < 1e-6);
});

test("a stored level fires exactly when the funding-adjusted loss reaches the stop's loss", () => {
  const rnd = mulberry32(2);
  for (let i = 0; i < 5000; i++) {
    const side: Side = rnd() < 0.5 ? 1 : -1;
    const entry = 50000 + rnd() * 20000;
    const stop = side === 1 ? entry * 0.95 : entry * 1.05;
    const f0 = (rnd() - 0.5) * 500;
    const f1 = f0 + (rnd() - 0.5) * 300;
    const level = storedLevel(side, stop, f0);
    const eff = effectiveStop(side, level, f1);
    // At the effective stop, price loss + funding paid equals the original loss at the stop.
    const loss = side * (entry - eff) + (f1 - f0);
    assert.ok(Math.abs(loss - Math.abs(entry - stop)) < 1e-6, `case ${i}`);
    assert.equal(stopHit(side, level, f1, eff - side * 1e-6), true);
    assert.equal(stopHit(side, level, f1, eff + side * 1e-3), false);
  }
});

test("settle: a clean stop pays back the safety deposit, a gap eats it, a deeper gap leaves a deficit", () => {
  const r = { side: 1 as Side, size: 1, entry: 60000, stop: 57000 };
  const deposit = minDeposit(BTC, r);
  const p = { ...r, deposit, fundingAtOpen: 0 };
  const clean = settle(BTC, p, 57000, 0);
  assert.ok(clean.payout > 0 && clean.deficit === 0);
  const gap = settle(BTC, p, 57000 * (1 - 0.049), 0); // a 4.9% gap past the stop: within G
  assert.ok(gap.deficit === 0, "a gap within G never leaves a deficit");
  const deep = settle(BTC, p, 57000 * (1 - 0.1), 0);
  assert.ok(deep.payout === 0 && deep.deficit > 0);
});

test("rounding a stop onto a bucket edge only ever moves it toward the entry", () => {
  const rnd = mulberry32(3);
  for (let i = 0; i < 2000; i++) {
    const side: Side = rnd() < 0.5 ? 1 : -1;
    const stop = 100 + rnd() * 100000;
    const r = roundStop(BTC, side, stop);
    if (side === 1) assert.ok(r >= stop * (1 - 1e-12));
    else assert.ok(r <= stop * (1 + 1e-12));
    assert.ok(Math.abs(r / stop - 1) <= BTC.bucketBps / 1e4 + 1e-12);
  }
});

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
