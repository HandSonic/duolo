import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import type { Shape } from "./shape";

/** One measure of a result: a line over dates, bars beside their names, or columns when there are many. Hovering tells
 *  each value; the table has them all. */
export function Figure({ shape, label }: { shape: Shape; label: string }) {
  const { locale } = useI18n();
  const exact = useMemo(() => new Intl.NumberFormat(locale, { maximumSignificantDigits: 10 }), [locale]);
  const short = useMemo(() => new Intl.NumberFormat(locale, { notation: "compact", maximumFractionDigits: 1 }), [locale]);
  const { names, values, form } = shape;
  if (form === "bars") {
    const max = Math.max(...values, 0);
    const min = Math.min(...values, 0);
    const span = max - min || 1;
    return (
      <div className="db-bars" role="img" aria-label={label}>
        {values.map((v, i) => (
          <div key={i} className="db-bar" title={`${names[i]} · ${exact.format(v)}`}>
            <span className="ellipsis">{names[i]}</span>
            <span className="db-bar-track">
              <i className={v < 0 ? "is-below" : ""} style={{ left: `${((Math.min(v, 0) - min) / span) * 100}%`, width: `${(Math.abs(v) / span) * 100}%` }} />
            </span>
            <b>{exact.format(v)}</b>
          </div>
        ))}
      </div>
    );
  }
  return <Plot names={names} values={values} line={form === "line"} label={label} exact={(v) => exact.format(v)} short={(v) => short.format(v)} />;
}

const HEIGHT = 168;
const TOP = 10;
const BOTTOM = 24;

/** The next round number up, so the grid has readable values. */
function round(v: number) {
  const unit = 10 ** Math.floor(Math.log10(Math.abs(v) || 1));
  return Math.sign(v) * (([1, 2, 2.5, 5, 10].find((n) => n * unit >= Math.abs(v)) ?? 10) * unit);
}

function Plot({ names, values, line, label, exact, short }: { names: string[]; values: number[]; line: boolean; label: string; exact(v: number): string; short(v: number): string }) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [point, setPoint] = useState<{ values: number[]; index: number } | null>(null);
  const hover = point?.values === values ? point.index : null;
  useLayoutEffect(() => {
    const el = box.current!;
    setWidth(el.clientWidth);
    const watch = new ResizeObserver(() => setWidth(el.clientWidth));
    watch.observe(el);
    return () => watch.disconnect();
  }, []);
  const max = Math.max(...values, 0) > 0 ? round(Math.max(...values)) : 0;
  const min = Math.min(...values, 0) < 0 ? round(Math.min(...values)) : 0;
  const span = max - min || 1;
  const left = 8 + 7 * Math.max(short(max).length, short(min).length, short((max + min) / 2).length);
  const inner = Math.max(1, width - left - 8);
  const step = inner / (line ? Math.max(1, values.length - 1) : values.length);
  const x = (i: number) => left + (line ? i * step : (i + 0.5) * step);
  const y = (v: number) => TOP + (1 - (v - min) / span) * (HEIGHT - TOP - BOTTOM);
  const thick = Math.max(1, Math.min(18, step - 2));
  const column = (v: number, i: number) => {
    const [a, b] = [y(0), y(v)];
    const r = Math.min(4, thick / 2, Math.abs(a - b));
    const way = b < a ? 1 : -1;
    const from = x(i) - thick / 2;
    return `M${from} ${a}V${b + way * r}Q${from} ${b} ${from + r} ${b}H${from + thick - r}Q${from + thick} ${b} ${from + thick} ${b + way * r}V${a}Z`;
  };
  // As many names as fit, always the same number of values apart: uneven steps would read as uneven time.
  const every = Math.max(1, Math.ceil(100 / step));
  const ticks = names.map((_, i) => i).filter((i) => i % every === 0);
  const clip = (name: string) => (name.length > 12 ? name.slice(0, 11) + "…" : name);
  return (
    <div className="db-figure" ref={box}>
      {width > 0 && (
        <svg width={width} height={HEIGHT} role="img" aria-label={label}
          onPointerMove={(e) => {
            const at = e.clientX - e.currentTarget.getBoundingClientRect().left - left;
            const index = Math.max(0, Math.min(values.length - 1, line ? Math.round(at / step) : Math.floor(at / step)));
            if (index !== hover) setPoint({ values, index });
          }}
          onPointerLeave={() => setPoint(null)}
        >
          {[max, (max + min) / 2, min].map((v, i) => (
            <g key={i}>
              <line x1={left} x2={width - 8} y1={y(v)} y2={y(v)} stroke="var(--line)" />
              <text x={left - 6} y={y(v) + 4} textAnchor="end">{short(v)}</text>
            </g>
          ))}
          {ticks.map((i, n) => (
            <text key={i} x={x(i)} y={HEIGHT - 6} textAnchor={n === 0 && line ? "start" : x(i) + 40 > width ? "end" : "middle"}>{clip(names[i])}</text>
          ))}
          {line ? (
            <>
              {hover !== null && <line x1={x(hover)} x2={x(hover)} y1={TOP} y2={HEIGHT - BOTTOM} stroke="var(--line-strong)" />}
              <polyline fill="none" stroke="var(--focus)" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" points={values.map((v, i) => `${x(i)},${y(v)}`).join(" ")} />
              {hover !== null && <circle cx={x(hover)} cy={y(values[hover])} r={4} fill="var(--focus)" stroke="var(--raised)" strokeWidth={2} />}
            </>
          ) : (
            values.map((v, i) => <path key={i} d={column(v, i)} fill="var(--focus)" opacity={hover === null || hover === i ? 1 : 0.55} />)
          )}
        </svg>
      )}
      {hover !== null && width > 0 && (
        <span className="db-tip" style={{ left: Math.max(60, Math.min(width - 60, x(hover))), top: Math.max(26, y(Math.max(values[hover], 0)) - 8) }}>
          <b>{exact(values[hover])}</b> {names[hover]}
        </span>
      )}
    </div>
  );
}
