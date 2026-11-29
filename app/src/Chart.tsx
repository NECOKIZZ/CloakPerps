import { useEffect, useRef, useState } from "react";
import { createChart, type IChartApi, type IPriceLine, type ISeriesApi, type UTCTimestamp } from "lightweight-charts";
import { INTERVALS, NETWORK, useCandles, type Candle, type Interval } from "./hl";

/**
 * A CSS colour token, as plain rgb() the chart library can parse: browsers report color-mix() results as
 * color(srgb …), so the colour is painted on a 1-pixel canvas and read back.
 */
function token(name: string): string {
  const el = document.createElement("span");
  el.style.color = `var(${name})`;
  document.body.appendChild(el);
  const c = getComputedStyle(el).color;
  el.remove();
  const cv = document.createElement("canvas");
  cv.width = cv.height = 1;
  const g = cv.getContext("2d", { willReadFrequently: true })!;
  g.fillStyle = c;
  g.fillRect(0, 0, 1, 1);
  const [r, gg, b] = g.getImageData(0, 0, 1, 1).data;
  return `rgb(${r}, ${gg}, ${b})`;
}

export interface Line { price: number; label: string; kind: "entry" | "stop" | "tp" }

export function Chart({ coin, lines }: { coin: string; lines: Line[] }) {
  const host = useRef<HTMLDivElement>(null);
  const chart = useRef<IChartApi | null>(null);
  const upCol = useRef("rgba(0,0,0,0)"), downCol = useRef("rgba(0,0,0,0)");
  const candles = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const volume = useRef<ISeriesApi<"Histogram"> | null>(null);
  const drawn = useRef<IPriceLine[]>([]);
  const [interval, setInterval_] = useState<Interval>("1h");
  const [legend, setLegend] = useState<Candle | null>(null);
  const [scheme, setScheme] = useState(() => matchMedia("(prefers-color-scheme: dark)").matches);

  useEffect(() => {
    const m = matchMedia("(prefers-color-scheme: dark)");
    const on = () => setScheme(m.matches);
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, []);

  useEffect(() => {
    if (!host.current) return;
    const up = token("--up"), down = token("--down");
    const c = createChart(host.current, {
      autoSize: true,
      layout: { background: { color: "transparent" }, textColor: token("--mute"), fontFamily: "Geist Variable, Inter Variable, sans-serif", fontSize: 11 },
      grid: { vertLines: { color: token("--line") }, horzLines: { color: token("--line") } },
      rightPriceScale: { borderColor: token("--line") },
      timeScale: { borderColor: token("--line"), timeVisible: true, secondsVisible: false },
      crosshair: { mode: 0 },
    });
    candles.current = c.addCandlestickSeries({ upColor: up, downColor: down, borderVisible: false, wickUpColor: up, wickDownColor: down });
    upCol.current = up.replace("rgb(", "rgba(").replace(")", ", 0.35)");
    downCol.current = down.replace("rgb(", "rgba(").replace(")", ", 0.35)");
    volume.current = c.addHistogramSeries({ priceScaleId: "vol", priceFormat: { type: "volume" } });
    c.priceScale("vol").applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });
    c.subscribeCrosshairMove((p) => {
      const d = p.seriesData.get(candles.current!) as { open: number; high: number; low: number; close: number } | undefined;
      if (d) setLegend({ t: 0, o: d.open, h: d.high, l: d.low, c: d.close, v: 0 });
    });
    chart.current = c;
    return () => { c.remove(); chart.current = null; drawn.current = []; };
  }, [scheme]);

  const toBar = (k: Candle) => ({ time: (k.t / 1000) as UTCTimestamp, open: k.o, high: k.h, low: k.l, close: k.c });
  const toVol = (k: Candle) => ({ time: (k.t / 1000) as UTCTimestamp, value: k.v, color: k.c >= k.o ? upCol.current : downCol.current });

  const data = useCandles(coin, interval, (k) => {
    candles.current?.update(toBar(k));
    volume.current?.update(toVol(k));
    setLegend(k);
  });

  useEffect(() => {
    if (!data || !candles.current) return;
    // Prices as Hyperliquid shows them: whole dollars for BTC, cents for most, more for small prices.
    const last = data.at(-1)?.c ?? 1;
    const precision = last >= 10_000 ? 0 : last >= 10 ? 2 : 4;
    candles.current.applyOptions({ priceFormat: { type: "price", precision, minMove: 1 / 10 ** precision } });
    candles.current.setData(data.map(toBar));
    volume.current?.setData(data.map(toVol));
    setLegend(data.at(-1) ?? null);
    chart.current?.timeScale().fitContent();
  }, [data, scheme]);

  useEffect(() => {
    const s = candles.current;
    if (!s) return;
    for (const l of drawn.current) s.removePriceLine(l);
    drawn.current = lines.map((l) => s.createPriceLine({
      price: l.price, title: l.label, lineWidth: 1, lineStyle: l.kind === "entry" ? 0 : 2, axisLabelVisible: true,
      color: l.kind === "stop" ? token("--down") : l.kind === "tp" ? token("--up") : token("--seal"),
    }));
  }, [lines, data, scheme]);

  const fmt = (x: number) => x.toLocaleString("en-US", { maximumFractionDigits: x < 10 ? 4 : 2 });
  return (
    <>
      <div className="ptabs">
        <div className="intervals">
          {(Object.keys(INTERVALS) as Interval[]).map((i) => (
            <button key={i} className={i === interval ? "on" : ""} onClick={() => setInterval_(i)}>{i}</button>
          ))}
        </div>
        <span className="muted" style={{ fontSize: 12 }}>Hyperliquid{NETWORK === "testnet" ? " testnet" : ""} · {coin}-USD</span>
      </div>
      <div className="chart-host">
        {legend && (
          <div className="chart-legend">
            O <span className={legend.c >= legend.o ? "up" : "down"}>{fmt(legend.o)}</span> H <span className={legend.c >= legend.o ? "up" : "down"}>{fmt(legend.h)}</span> L{" "}
            <span className={legend.c >= legend.o ? "up" : "down"}>{fmt(legend.l)}</span> C <span className={legend.c >= legend.o ? "up" : "down"}>{fmt(legend.c)}</span>
          </div>
        )}
        {!data && <div className="empty">Loading Hyperliquid's chart…</div>}
        <div ref={host} style={{ position: "absolute", inset: 0 }} />
      </div>
    </>
  );
}
