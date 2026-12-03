import { useCallback, useEffect, useMemo, useState } from "react";
import type { WalletClient } from "viem";
import { MARKETS, type MarketConfig } from "../../src/deploy/markets";
import type { Deployment } from "../../src/deploy/types";
import { minDeposit, feeOf, type MarketParams } from "../../src/sdk/rules";
import { STATE, type Position, type Trader } from "../../src/sdk/trader";
import type { Order } from "../../src/sdk/notes";
import { allCtx, setNetwork, NETWORK, useMarket, type Ctx } from "./hl";
import { connectWallet, loadDeployment, publicClient } from "./chain";
import { ABIS, openAccount } from "./account";
import { Chart, type Line } from "./Chart";

// ---------------------------------------------------------------------------------------------------------------
// formatting

const usd6 = (x: bigint) => Number(x) / 1e6;
const money = (x: number, d = 2) => "$" + x.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
const px = (x: number) => x.toLocaleString("en-US", { maximumFractionDigits: x < 1 ? 5 : x < 100 ? 4 : x < 10_000 ? 2 : 1 });
const big = (x: number) => (x >= 1e9 ? `$${(x / 1e9).toFixed(2)}B` : x >= 1e6 ? `$${(x / 1e6).toFixed(2)}M` : money(x, 0));
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const paramsOf = (m: MarketConfig): MarketParams => ({ K: m.K, maxLev: BigInt(m.maxLev), maxLossBps: BigInt(m.maxLossBps), gapBps: BigInt(m.gapBps), feeBps: BigInt(m.feeBps) });

function CloakMark() {
  return (
    <picture>
      <source srcSet="/cloak-mark-light.svg" media="(prefers-color-scheme: dark)" />
      <img src="/cloak-mark.svg" alt="" />
    </picture>
  );
}

// ---------------------------------------------------------------------------------------------------------------
// the account: wallet, private keys, notes and positions

interface Row {
  p: Position;
  m: MarketConfig;
  state: number;
  entry: number;
  exit: number;
  claimable: boolean;
  outcome: number | null; // usd, gain - loss, once claimable
}

function useAccount(dep: Deployment | null) {
  const [wallet, setWallet] = useState<WalletClient | null>(null);
  const [trader, setTrader] = useState<Trader | null>(null);
  const [rows, setRows] = useState<Row[]>([]);
  const [balance, setBalance] = useState<bigint | null>(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [tick, setTick] = useState(0);

  const run = useCallback(async (what: string, f: () => Promise<unknown>) => {
    setBusy(what);
    setError("");
    try {
      await f();
    } catch (e) {
      const m = String((e as { shortMessage?: string; message?: string }).shortMessage ?? (e as Error).message ?? e);
      setError(friendly(m));
    } finally {
      setBusy("");
      setTick((t) => t + 1);
    }
  }, []);

  const connect = () => run("Connecting your wallet…", async () => setWallet(await connectWallet()));
  const open = () => run("Sign in your wallet to open your private account…", async () => {
    const t = await openAccount(wallet!, dep!);
    setBusy("Finding your notes on chain…");
    await t.recover();
    setTrader(t);
  });

  // Positions as the chain sees them, refreshed every few seconds.
  useEffect(() => {
    if (!trader) return;
    let on = true;
    const load = async () => {
      const out: Row[] = [];
      for (const p of trader.positions) {
        const r = await trader.read<readonly unknown[]>("positions", [p.commit]);
        const m = MARKETS[Number(p.order.market)]!;
        let claimable = false, outcome: number | null = null;
        if (r[2] !== STATE.PENDING_OPEN) {
          try {
            const [gain, loss] = await trader.read<readonly [bigint, bigint, bigint]>("outcomeOf", [p.commit]);
            claimable = true;
            outcome = usd6(gain) - usd6(loss);
          } catch { /* still open */ }
        }
        out.push({ p, m, state: r[2] as number, entry: usd6(r[9] as bigint), exit: usd6(r[11] as bigint), claimable, outcome });
      }
      if (on) { setRows(out); setBalance(trader.balance()); }
    };
    load();
    const id = setInterval(load, 5000);
    return () => { on = false; clearInterval(id); };
  }, [trader, tick]);

  return { wallet, trader, rows, balance, busy, error, run, connect, open, refresh: () => setTick((t) => t + 1) };
}

type Account = ReturnType<typeof useAccount>;

/** The contract's refusals, in words. */
function friendly(m: string): string {
  const all = m;
  if (/FloatShort/.test(all)) return "The pool's float on Hyperliquid is fully used right now, so it can't take this position. Try a smaller size, or later.";
  if (/FundShort/.test(all)) return "The backup fund can't cover more stops near this price right now. Try a different stop, a smaller size, or later.";
  if (/TooLarge/.test(all)) return "Above the size cap for one position, or for this market right now.";
  if (/MarketClosed/.test(all)) return "This market is taking closes only right now.";
  if (/Stale/.test(all)) return "Prices from Hyperliquid are late. Try again in a moment.";
  if (/User rejected|denied/i.test(all)) return "Cancelled in your wallet.";
  if (/too many requests/i.test(all)) return "Too many requests to the relay: wait a minute.";
  return m.split("\n")[0]!;
}

// ---------------------------------------------------------------------------------------------------------------

export function App() {
  const [dep, setDep] = useState<Deployment | null | undefined>(undefined);
  useEffect(() => {
    loadDeployment().then((d) => {
      // Read the Hyperliquid the pool trades on: its prices are the ones fills happen at.
      setNetwork(d?.hyperliquid ?? "mainnet");
      setDep(d);
    });
  }, []);
  if (dep === undefined) return <div className="empty" style={{ padding: 40 }}>Loading…</div>;
  return <TradePage dep={dep} />;
}

function TradePage({ dep }: { dep: Deployment | null }) {
  const acct = useAccount(dep);
  const [mi, setMi] = useState(0);
  const market = MARKETS[mi]!;
  const { ctx, book, trades } = useMarket(market.coin);
  const [marks, setMarks] = useState<Record<string, Ctx>>({});
  useEffect(() => {
    const load = () => allCtx().then(setMarks).catch(() => {});
    load();
    const id = setInterval(load, 10_000);
    return () => clearInterval(id);
  }, []);

  const lines: Line[] = useMemo(() => acct.rows.filter((r) => r.m.coin === market.coin && r.state === STATE.OPEN && !r.claimable).flatMap((r) => {
    const l: Line[] = [{ price: r.entry, label: "Entry", kind: "entry" }, { price: usd6(r.p.order.stopPx), label: "Stop", kind: "stop" }];
    if (r.p.order.tpPx) l.push({ price: usd6(r.p.order.tpPx), label: "TP", kind: "tp" });
    return l;
  }), [acct.rows, market.coin]);

  return (
    <>
      <TopBar acct={acct} dep={dep} />
      <main className="trade">
        <MarketBar market={market} ctx={ctx} marks={marks} onPick={setMi} />
        <section className="panel chart"><Chart coin={market.coin} lines={lines} /></section>
        <section className="panel book"><Book book={book} trades={trades} coin={market.coin} /></section>
        <aside className="panel form"><OrderForm market={market} ctx={ctx} acct={acct} dep={dep} /></aside>
        <section className="panel bottom"><Bottom acct={acct} marks={marks} dep={dep} /></section>
        <footer className="foot">
          Cloaked Perps, by <a href="https://oncloak.xyz">Cloak</a>. Testnet: {dep?.coreKind === "keeper"
            ? `the pool's orders fill on Hyperliquid ${dep.hyperliquid}'s real book, with test USDC.`
            : "trades fill on paper Hyperliquid at Hyperliquid's real prices, with test USDC."} Market data from Hyperliquid's public API.
          Not affiliated with Hyperliquid. Open source: <a href="https://github.com/NECOKIZZ/CloakPerps">read the code</a>.
        </footer>
      </main>
    </>
  );
}

function TopBar({ acct, dep }: { acct: Account; dep: Deployment | null | undefined }) {
  const [menu, setMenu] = useState(false);
  return (
    <header className="top">
      <a className="brand" href="/"><CloakMark /><span>Cloaked Perps</span></a>
      <div className="top-r">
        <span className="pill seal">Testnet</span>
        {!acct.wallet ? (
          <button className="btn primary small" onClick={acct.connect} disabled={!!acct.busy}>Connect</button>
        ) : !acct.trader ? (
          <button className="btn primary small" onClick={acct.open} disabled={!!acct.busy || !dep}>Go private</button>
        ) : (
          <div className="wallet-menu">
            <button className="btn small wallet-btn" onClick={() => setMenu(!menu)}><span className="dot" />{short(acct.wallet.account!.address)}</button>
            {menu && (
              <>
                <div className="menu-scrim" onClick={() => setMenu(false)} />
                <div className="menu">
                  <a href={`https://elysium.kinetiq.xyz/testnet-explorer/address/${acct.wallet.account!.address}`} target="_blank" rel="noreferrer">View wallet on explorer</a>
                  <button onClick={() => { setMenu(false); acct.refresh(); }}>Refresh</button>
                </div>
              </>
            )}
          </div>
        )}
      </div>
    </header>
  );
}

function MarketBar({ market, ctx, marks, onPick }: { market: MarketConfig; ctx: Ctx | null; marks: Record<string, Ctx>; onPick: (i: number) => void }) {
  const [open, setOpen] = useState(false);
  const change = ctx ? ctx.markPx - ctx.prevDayPx : 0;
  const pct = ctx && ctx.prevDayPx ? (change / ctx.prevDayPx) * 100 : 0;
  const [countdown, setCountdown] = useState("");
  useEffect(() => {
    const f = () => { const s = 3600 - Math.floor(Date.now() / 1000) % 3600; setCountdown(`${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`); };
    f();
    const id = setInterval(f, 1000);
    return () => clearInterval(id);
  }, []);
  const v = (x: string | null) => x ?? <span className="shimmer" style={{ width: 60, height: 12 }} />;
  return (
    <section className="panel mkt">
      <div className="mkt-coin">
        <button onClick={() => setOpen(!open)}>
          <span className="coin-dot">{market.coin.slice(0, 1)}</span>
          <span className="sym">{market.coin}-USD</span>
          <span className="pill live">{market.maxLev}x</span>
          <span className="chev">▾</span>
        </button>
        {open && (
          <>
            <div className="menu-scrim" onClick={() => setOpen(false)} />
            <div className="coin-list">
              {MARKETS.map((m, i) => {
                const c = marks[m.coin];
                const ch = c && c.prevDayPx ? ((c.markPx - c.prevDayPx) / c.prevDayPx) * 100 : 0;
                return (
                  <button key={m.coin} className={m.coin === market.coin ? "on" : ""} onClick={() => { onPick(i); setOpen(false); }}>
                    <span className="coin-dot">{m.coin.slice(0, 1)}</span>
                    <b>{m.coin}-USD <span className="pill" style={{ marginLeft: 4 }}>{m.maxLev}x</span></b>
                    <span className="num">{c ? px(c.markPx) : "–"}</span>
                    <span className={`num ${ch >= 0 ? "up" : "down"}`}>{c ? `${ch >= 0 ? "+" : ""}${ch.toFixed(2)}%` : ""}</span>
                  </button>
                );
              })}
            </div>
          </>
        )}
      </div>
      <div className="mkt-stat"><span className="k">Mark</span><span className="v">{v(ctx && px(ctx.markPx))}</span></div>
      <div className="mkt-stat"><span className="k">Oracle</span><span className="v">{v(ctx && px(ctx.oraclePx))}</span></div>
      <div className="mkt-stat"><span className="k">24h change</span><span className={`v ${change >= 0 ? "up" : "down"}`}>{v(ctx && `${change >= 0 ? "+" : ""}${px(change)} / ${pct >= 0 ? "+" : ""}${pct.toFixed(2)}%`)}</span></div>
      <div className="mkt-stat"><span className="k">24h volume</span><span className="v">{v(ctx && big(ctx.dayNtlVlm))}</span></div>
      <div className="mkt-stat"><span className="k">Open interest</span><span className="v">{v(ctx && big(ctx.openInterest * ctx.markPx))}</span></div>
      <div className="mkt-stat"><span className="k">Funding / countdown</span><span className="v"><span className={ctx && ctx.funding < 0 ? "down" : "up"}>{v(ctx && `${(ctx.funding * 100).toFixed(4)}%`)}</span> {countdown}</span></div>
    </section>
  );
}

function Book({ book, trades, coin }: { book: ReturnType<typeof useMarket>["book"]; trades: ReturnType<typeof useMarket>["trades"]; coin: string }) {
  const [tab, setTab] = useState<"book" | "trades">("book");
  const rows = 11;
  const asks = (book?.asks ?? []).slice(0, rows);
  const bids = (book?.bids ?? []).slice(0, rows);
  const cum = (l: { sz: number }[]) => l.reduce<number[]>((a, x) => [...a, (a.at(-1) ?? 0) + x.sz], []);
  const ca = cum(asks), cb = cum(bids);
  const max = Math.max(ca.at(-1) ?? 0, cb.at(-1) ?? 0) || 1;
  const spread = asks[0] && bids[0] ? asks[0].px - bids[0].px : 0;
  return (
    <>
      <div className="ptabs">
        <div className="tabs">
          <button className={tab === "book" ? "on" : ""} onClick={() => setTab("book")}>Order book</button>
          <button className={tab === "trades" ? "on" : ""} onClick={() => setTab("trades")}>Trades</button>
        </div>
      </div>
      {tab === "book" ? (
        <div className="ob">
          <div className="ob-head"><span>Price</span><span>Size ({coin})</span><span>Total ({coin})</span></div>
          {!book && <div className="empty">Loading Hyperliquid's book…</div>}
          {asks.map((l, i) => ({ l, t: ca[i]! })).reverse().map(({ l, t }) => (
            <div className="ob-row ask" key={`a${l.px}`}><i style={{ width: `${(t / max) * 100}%` }} /><span>{px(l.px)}</span><span>{l.sz}</span><span>{+t.toFixed(5)}</span></div>
          ))}
          {book && <div className="ob-mid num"><span>Spread</span><span>{px(spread)}</span><span>{bids[0] ? ((spread / bids[0].px) * 100).toFixed(3) : 0}%</span></div>}
          {bids.map((l, i) => (
            <div className="ob-row bid" key={`b${l.px}`}><i style={{ width: `${(cb[i]! / max) * 100}%` }} /><span>{px(l.px)}</span><span>{l.sz}</span><span>{+cb[i]!.toFixed(5)}</span></div>
          ))}
        </div>
      ) : (
        <div className="ob trades-list">
          <div className="ob-head"><span>Price</span><span>Size ({coin})</span><span>Time</span></div>
          {trades.length === 0 && <div className="empty">Waiting for Hyperliquid's trades…</div>}
          {trades.slice(0, 26).map((t, i) => (
            <div className={`ob-row ${t.side === "B" ? "bid" : "ask"}`} key={`${t.time}-${i}`}><span>{px(t.px)}</span><span>{t.sz}</span><span>{new Date(t.time).toLocaleTimeString([], { hour12: false })}</span></div>
          ))}
        </div>
      )}
    </>
  );
}

// ---------------------------------------------------------------------------------------------------------------
// the order form: size, leverage, a stop the rules allow (set for you), an optional take-profit

const SLIPPAGE = 0.005; // the order's limit: 0.5% past the mark

function OrderForm({ market, ctx, acct, dep }: { market: MarketConfig; ctx: Ctx | null; acct: Account; dep: Deployment | null | undefined }) {
  const [side, setSide] = useState<1n | 0n>(1n);
  const [size, setSize] = useState("1000");
  const [lev, setLev] = useState(5);
  const [stop, setStop] = useState("");
  const [stopTouched, setStopTouched] = useState(false);
  const [tpOn, setTpOn] = useState(false);
  const [tp, setTp] = useState("");
  const [modal, setModal] = useState<"deposit" | "withdraw" | null>(null);
  useEffect(() => { setLev((l) => Math.min(l, market.maxLev)); setStopTouched(false); setTp(""); }, [market.coin]);

  const mark = ctx?.markPx ?? 0;
  const P = paramsOf(market);
  const long = side === 1n;
  const limit = mark * (long ? 1 + SLIPPAGE : 1 - SLIPPAGE);
  // The farthest stop the rules allow at this leverage: lose at most min(80%, 1 - lev x G) of the deposit there.
  const share = Math.min(market.maxLossBps / 1e4, 1 - lev * (market.gapBps / 1e4));
  const autoDist = Math.max(0.001, share / lev - market.feeBps / 1e4 - 0.0005);
  const autoStop = limit * (long ? 1 - autoDist : 1 + autoDist);
  useEffect(() => { if (!stopTouched && mark) setStop(px(autoStop).replace(/,/g, "")); }, [autoStop, stopTouched, mark]);

  const sizeUsd = Number(size) || 0;
  const lots = mark ? BigInt(Math.floor((sizeUsd / mark) * Number(market.K))) : 0n;
  const toU6 = (x: number) => BigInt(Math.round(x * 1e6));
  const order: Order | null = mark && lots > 0n && Number(stop) > 0 ? {
    market: BigInt(market.id), side, lots, limitPx: toU6(limit), stopPx: toU6(Number(stop)), tpPx: tpOn && Number(tp) > 0 ? toU6(Number(tp)) : 0n,
  } : null;
  const notional = order ? (Number(lots) / Number(market.K)) * limit : 0;
  const stopOk = order ? (long ? order.stopPx < order.limitPx : order.stopPx > order.limitPx) : false;
  const tpOk = !order || order.tpPx === 0n || (long ? order.tpPx > order.limitPx : order.tpPx < order.limitPx);
  const levDeposit = order ? toU6(notional / lev) : 0n;
  const need = order && stopOk ? minDeposit(P, order) : 0n;
  const deposit = need > levDeposit ? need : levDeposit;
  const fee = order ? feeOf(P, order.lots, order.limitPx) : 0n;
  const lossAtStop = order && stopOk ? (Number(lots) / Number(market.K)) * Math.abs(limit - Number(stop)) + usd6(fee) : 0;
  const effLev = deposit > 0n ? notional / usd6(deposit) : 0;
  const tooBig = order ? order.lots > market.maxPositionLots : false;

  const deployed = !!dep;
  const ready = deployed && !!acct.trader;
  const canPlace = ready && !!order && stopOk && tpOk && !tooBig && !acct.busy && (acct.balance ?? 0n) >= deposit + fee;

  const place = () => acct.run(`Proving your order privately… then confirm in your wallet`, async () => {
    await acct.trader!.open(order!, deposit);
  });

  return (
    <>
      <div className="balance">
        <div className="row"><span className="muted" style={{ fontSize: 12.5 }}>Private balance</span><span className="pill live">Only you can see it</span></div>
        <div className="row">
          <span className="stat">{acct.balance === null ? "—" : money(usd6(acct.balance))}</span>
          <div className="acts">
            <button className="btn small" disabled={!ready || !!acct.busy} onClick={() => setModal("deposit")}>Deposit</button>
            <button className="btn small" disabled={!ready || !!acct.busy || !acct.balance} onClick={() => setModal("withdraw")}>Withdraw</button>
          </div>
        </div>
      </div>

      <div className="seg">
        <button className={long ? "on long" : ""} onClick={() => setSide(1n)}>Buy / Long</button>
        <button className={!long ? "on short" : ""} onClick={() => setSide(0n)}>Sell / Short</button>
      </div>

      <div className="swap-box">
        <div className="k"><span>Size</span><span>{lots > 0n ? `${(Number(lots) / Number(market.K)).toLocaleString("en-US", { maximumFractionDigits: 6 })} ${market.coin}` : ""}</span></div>
        <div className="amt">
          <input inputMode="decimal" value={size} onChange={(e) => setSize(e.target.value.replace(/[^0-9.]/g, ""))} placeholder="0" />
          <span className="token-sel"><span className="coin-dot">$</span>USD</span>
        </div>
      </div>

      <div>
        <div className="row" style={{ marginBottom: 6 }}><span className="muted" style={{ fontSize: 12.5 }}>Leverage</span><span className="muted" style={{ fontSize: 12 }}>at most {market.maxLev}x</span></div>
        <div className="lev-row">
          <input type="range" min={1} max={market.maxLev} step={1} value={lev} onChange={(e) => { setLev(+e.target.value); setStopTouched(false); }} />
          <span className="lev">{lev}x</span>
        </div>
      </div>

      <label className="field">
        <label>Stop</label>
        <input inputMode="decimal" value={stop} onChange={(e) => { setStop(e.target.value.replace(/[^0-9.]/g, "")); setStopTouched(true); }} />
        <span className="unit">USD</span>
      </label>
      {stopTouched && <button className="btn small" style={{ justifySelf: "start", alignSelf: "flex-start" }} onClick={() => setStopTouched(false)}>Use the farthest stop at {lev}x</button>}
      {order && !stopOk && <div className="status err">The stop must be {long ? "below" : "above"} the entry.</div>}

      <label className="switch">
        <span><b>Take profit</b><em>Closes the position at this price, even while you're away.</em></span>
        <input type="checkbox" checked={tpOn} onChange={(e) => { setTpOn(e.target.checked); if (e.target.checked && !tp && mark) setTp(px(mark * (long ? 1.05 : 0.95)).replace(/,/g, "")); }} />
      </label>
      {tpOn && (
        <label className="field">
          <label>Take profit</label>
          <input inputMode="decimal" value={tp} onChange={(e) => setTp(e.target.value.replace(/[^0-9.]/g, ""))} />
          <span className="unit">USD</span>
        </label>
      )}
      {!tpOk && <div className="status err">The take-profit must be {long ? "above" : "below"} the entry.</div>}
      <p className="muted" style={{ fontSize: 12, margin: "6px 0 0" }}>
        Your stop is a trigger, as on every exchange: in a fast market it can fill past your stop, and the jump comes out of
        this position's deposit. You never lose more than you deposited.
      </p>

      <div className="summary">
        <div className="kv"><span>Entry, at most</span><span>{mark ? px(limit) : "–"}</span></div>
        <div className="kv"><span>If stopped at your stop, you lose</span><span>{order && stopOk ? money(lossAtStop) : "–"}</span></div>
        <div className="kv"><span>Room for a jump past the stop (back to you if there's none)</span><span>{order && stopOk ? money(usd6(deposit) - lossAtStop) : "–"}</span></div>
        <div className="kv"><span>Most you can lose</span><span>{order && stopOk ? money(usd6(deposit)) : "–"}</span></div>
        <div className="kv"><span>Leverage</span><span>{effLev ? `${effLev.toFixed(2)}x` : "–"}</span></div>
        <div className="kv"><span>Fee (0.05%)</span><span>{order ? money(usd6(fee)) : "–"}</span></div>
        <div className="kv total"><span>Locked from your balance <span className="priv">private</span></span><span>{order && stopOk ? money(usd6(deposit + fee)) : "–"}</span></div>
      </div>

      {!deployed ? (
        <button className="btn big" disabled>{dep === undefined ? "Loading…" : "Testnet deploy pending"}</button>
      ) : !acct.wallet ? (
        <button className="btn primary big" onClick={acct.connect} disabled={!!acct.busy}>Connect</button>
      ) : !acct.trader ? (
        <button className="btn primary big" onClick={acct.open} disabled={!!acct.busy}>Go private</button>
      ) : (
        <button className={`btn big ${long ? "long" : "short"}`} disabled={!canPlace} onClick={place}>
          {tooBig ? "Above the per-position cap" : (acct.balance ?? 0n) < deposit + fee ? "Deposit first" : long ? "Place long privately" : "Place short privately"}
        </button>
      )}
      {(acct.busy || acct.error) && <div className={`status ${acct.error ? "err" : ""}`}>{acct.busy || acct.error}</div>}

      <div className="privacy">
        <b>What the chain sees</b>
        <span>An order from Cloaked Perps: market, side, size, stop and take-profit. Not who placed it, how much was locked behind it, or any other position of yours.</span>
        <span>Your balance and deposit live as private notes only your keys can read.</span>
      </div>
      {!deployed && dep !== undefined && (
        <div className="notice"><b>Testnet, not yet deployed.</b> Market data is live from Hyperliquid. Trading opens when Cloaked Perps is deployed to Elysium testnet.</div>
      )}
      {modal && acct.trader && <MoneyModal kind={modal} acct={acct} dep={dep!} onClose={() => setModal(null)} />}
    </>
  );
}

function MoneyModal({ kind, acct, dep, onClose }: { kind: "deposit" | "withdraw"; acct: Account; dep: Deployment; onClose: () => void }) {
  const [amount, setAmount] = useState(kind === "deposit" ? "1000" : acct.balance ? String(usd6(acct.balance)) : "");
  const [wallet, setWallet] = useState<bigint | null>(null);
  useEffect(() => {
    if (kind !== "deposit") return;
    publicClient.readContract({ address: dep.usdc, abi: ABIS.usdc, functionName: "balanceOf", args: [acct.wallet!.account!.address] } as never).then((b) => setWallet(b as bigint));
  }, [kind, acct.busy]);
  const v = BigInt(Math.round((Number(amount) || 0) * 1e6));
  const t = acct.trader!;
  return (
    <div className="modal-scrim" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h2>{kind === "deposit" ? "Deposit to your private balance" : "Withdraw to your wallet"}</h2>
        <p>{kind === "deposit"
          ? "The deposit itself is public, as any deposit is: your wallet and the amount. From then on the balance is private notes."
          : "Leaves your private balance to your wallet. The amount and your wallet become public; nothing ties them to your positions."}</p>
        <div className="swap-box">
          <div className="k"><span>Amount</span><span>{kind === "deposit" ? (wallet === null ? "" : `Wallet: ${money(usd6(wallet))}`) : `Private: ${money(usd6(acct.balance ?? 0n))}`}</span></div>
          <div className="amt">
            <input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^0-9.]/g, ""))} />
            <span className="token-sel"><span className="coin-dot">$</span>USDC</span>
          </div>
        </div>
        {kind === "deposit" && (
          <p className="muted" style={{ fontSize: 12.5 }}>Minting and depositing need a little Elysium testnet HYPE for gas: <a href="https://elysium.kinetiq.xyz/testnet-faucet" target="_blank" rel="noreferrer">get some from the faucet</a>.</p>
        )}
        {kind === "deposit" && (
          <button className="btn small" style={{ justifySelf: "start" }} disabled={!!acct.busy} onClick={() => acct.run("Minting 10,000 test USDC…", () => t.mintTestUsdc(10_000_000_000n))}>Get 10,000 test USDC</button>
        )}
        <button className="btn primary big" disabled={!!acct.busy || v <= 0n || (kind === "withdraw" && v > (acct.balance ?? 0n))}
          onClick={() => acct.run(kind === "deposit" ? "Depositing…" : "Proving the withdrawal privately…", async () => {
            if (kind === "deposit") await t.deposit(v); else await t.withdraw(v);
            onClose();
          })}>
          {kind === "deposit" ? "Deposit" : "Withdraw"}
        </button>
        {(acct.busy || acct.error) && <div className={`status ${acct.error ? "err" : ""}`}>{acct.busy || acct.error}</div>}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------------------
// positions and the balance, along the bottom

function Bottom({ acct, marks, dep }: { acct: Account; marks: Record<string, Ctx>; dep: Deployment | null }) {
  const [tab, setTab] = useState<"positions" | "balance" | "pool">("positions");
  const rows = acct.rows;
  const statusOf = (r: Row) => r.state === STATE.PENDING_OPEN ? "Opening in the next batch" : r.state === STATE.PENDING_CLOSE ? "Closing in the next batch"
    : r.state === STATE.CANCELLED ? "Not filled: claim your deposit back" : r.state === STATE.CLOSED ? "Closed" : r.claimable ? "Closed by your stop or take-profit" : "Open";
  return (
    <>
      <div className="ptabs">
        <div className="tabs">
          <button className={tab === "positions" ? "on" : ""} onClick={() => setTab("positions")}>Positions{rows.length ? ` (${rows.length})` : ""}</button>
          <button className={tab === "balance" ? "on" : ""} onClick={() => setTab("balance")}>Private balance</button>
          <button className={tab === "pool" ? "on" : ""} onClick={() => setTab("pool")}>Pool</button>
        </div>
      </div>
      {tab === "pool" ? <PoolHealth dep={dep} /> : tab === "positions" ? (
        !acct.trader ? <div className="empty">Go private to see your positions. They're found again from the chain on any device you sign in on.</div>
        : rows.length === 0 ? <div className="empty">No open positions yet.</div>
        : (
          <div className="tbl-wrap">
            <table className="tbl">
              <thead><tr><th>Market</th><th>Size</th><th>Entry</th><th>Mark</th><th>PnL</th><th>Stop</th><th>Take profit</th><th>Deposit</th><th>Status</th><th /></tr></thead>
              <tbody>
                {rows.map((r) => {
                  const o = r.p.order, long = o.side === 1n, coins = Number(o.lots) / Number(r.m.K);
                  const mark = marks[r.m.coin]?.markPx ?? 0;
                  const pnl = r.outcome ?? (r.entry && mark && r.state === STATE.OPEN ? (long ? 1 : -1) * coins * (mark - r.entry) : null);
                  return (
                    <tr key={String(r.p.commit)}>
                      <td className="txt"><b>{r.m.coin}</b> <span className={`side-tag ${long ? "up" : "down"}`}>{long ? "Long" : "Short"}</span></td>
                      <td>{coins} {r.m.coin}</td>
                      <td>{r.entry ? px(r.entry) : "–"}</td>
                      <td>{mark ? px(mark) : "–"}</td>
                      <td className={pnl === null ? "" : pnl >= 0 ? "up" : "down"}>{pnl === null ? "–" : `${pnl >= 0 ? "+" : "-"}${money(Math.abs(pnl))}`}</td>
                      <td>{px(usd6(o.stopPx))}</td>
                      <td>{o.tpPx ? px(usd6(o.tpPx)) : "–"}</td>
                      <td>{money(usd6(r.p.deposit))} <span className="pill live" style={{ marginLeft: 4 }}>private</span></td>
                      <td className="txt muted">{statusOf(r)}</td>
                      <td className="txt">
                        {r.claimable ? (
                          <button className="btn small" disabled={!!acct.busy} onClick={() => acct.run("Proving your claim privately…", () => acct.trader!.claim(r.p))}>Claim</button>
                        ) : r.state === STATE.OPEN ? (
                          <button className="btn small" disabled={!!acct.busy || !mark} onClick={() => acct.run("Proving the close privately…", () => acct.trader!.close(r.p, BigInt(Math.round(mark * (long ? 0.99 : 1.01) * 1e6))))}>Close</button>
                        ) : null}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )
      ) : (
        <div className="empty" style={{ display: "grid", gap: 6 }}>
          {!acct.trader ? "Go private to see your private balance." : (
            <>
              <span><b style={{ color: "var(--text)" }}>{money(usd6(acct.balance ?? 0n))}</b> in {acct.trader.notes.filter((n) => n.amount > 0n).length} private notes.</span>
              <span>Each note is a commitment on chain: nobody but you can read its amount or tell it's yours. Locked deposits in open positions aren't counted here.</span>
            </>
          )}
        </div>
      )}
    </>
  );
}

/** The pool's health, for anyone to check: the backup fund, and the float on Hyperliquid against what it must hold. */
function PoolHealth({ dep }: { dep: Deployment | null }) {
  const [h, setH] = useState<{ fund: number; need: number; value: number } | null>(null);
  useEffect(() => {
    if (!dep) return;
    let on = true;
    const load = () => publicClient.readContract({ address: dep.pool, abi: ABIS.pool, functionName: "health" } as never)
      .then((r) => { const [f, n, v] = r as readonly [bigint, bigint, bigint]; if (on) setH({ fund: usd6(f), need: usd6(n), value: usd6(v) }); })
      .catch(() => {});
    load();
    const id = setInterval(load, 10_000);
    return () => { on = false; clearInterval(id); };
  }, [dep]);
  if (!dep) return <div className="empty">The pool isn't deployed yet.</div>;
  const used = h && h.value > 0 ? Math.min(1, h.need / h.value) : 0;
  const hlUrl = dep.hlAccount ? `https://app.hyperliquid${dep.hyperliquid === "testnet" ? "-testnet" : ""}.xyz/explorer/address/${dep.hlAccount}` : null;
  return (
    <div className="empty" style={{ display: "grid", gap: 10, maxWidth: 640 }}>
      <div className="summary">
        <div className="kv"><span>Backup fund (takes any gap past a stop)</span><span>{h ? money(h.fund) : "–"}</span></div>
        <div className="kv"><span>Float on Hyperliquid {NETWORK} (the pool account's value)</span><span>{h ? money(h.value) : "–"}</span></div>
        <div className="kv"><span>Float needed for every open position</span><span>{h ? money(h.need) : "–"}</span></div>
        <div className="kv total"><span>Float used</span><span>{h ? `${(used * 100).toFixed(1)}%` : "–"}</span></div>
      </div>
      <span>
        {dep.coreKind === "keeper"
          ? <>Every batch's net order goes to the pool's own account on Hyperliquid {NETWORK}{hlUrl && <> (<a href={hlUrl} target="_blank" rel="noreferrer">see it on Hyperliquid's explorer</a>)</>}. Only the net shows there: one account, every trader inside it.</>
          : <>Paper Hyperliquid: fills at Hyperliquid's real prices, no real orders.</>}
      </span>
      <span>{dep.relay ? "Private actions go through Cloak's relay: your wallet never sends an open, close, claim or withdrawal." : "No relay set: private actions are sent from your wallet (local testing only)."}</span>
    </div>
  );
}
