import { useMemo, useState, type ReactNode } from "react";
import { BarChart3, ChevronRight, Table2 } from "lucide-react";
import { useT } from "../../i18n";
import { alignsNumbers, clip, type Report } from "./analysis";
import { shapeOf } from "./shape";
import { Figure } from "./Figure";
import { withoutComments } from "./sql";

/** What a statement is about when nobody said: its beginning, without the comments. */
export function titleOf(sql: string, title?: string) {
  if (title) return title;
  const plain = withoutComments(sql).replace(/\s+/g, " ").trim();
  return plain.length > 72 ? clip(plain, 71) + "…" : plain;
}

/** One result, drawn the same in the chat and on the analysis page: a chart where its shape makes one, the rows
 *  otherwise, and the statement under it. */
export function ResultBlock({ id, title, measure, source, report, most, hot, tools, place, children }: {
  id: string;
  title: string;
  measure?: string;
  /** Where it came from: the connection, and when. */
  source: string;
  report: Report;
  /** How many rows are drawn; the others are counted. */
  most: number;
  hot: boolean;
  tools: ReactNode;
  /** Which of the two it is, for finding it. */
  place: "chat" | "page";
  /** Takes the place of the chart and the rows. */
  children?: ReactNode;
}) {
  const t = useT();
  const { result, sql } = report;
  const shape = useMemo(() => shapeOf(result, measure), [result, measure]);
  const [table, setTable] = useState(false);
  const [open, setOpen] = useState(false);
  const right = alignsNumbers(result);
  const left = result.rows.length - most;
  return (
    <article className={`db-res${hot ? " is-hot" : ""}`} {...{ [place === "chat" ? "data-db-card" : "data-db-block"]: id }}>
      <header>
        <strong className="ellipsis" title={title}>{title}</strong>
        <small className="ellipsis">{source}</small>
        <span className="grow" />
        {shape && !children && (
          <span className="db-seg" role="group">
            <button aria-pressed={!table} title={t("db.asChart")} aria-label={t("db.asChart")} onClick={() => setTable(false)}><BarChart3 size={13} /></button>
            <button aria-pressed={table} title={t("db.asTable")} aria-label={t("db.asTable")} onClick={() => setTable(true)}><Table2 size={13} /></button>
          </span>
        )}
        {tools}
      </header>
      {children ?? (
        <div className="db-res-body">
          {shape && !table ? (
            <Figure shape={shape} label={`${title} · ${result.columns[shape.measure]}`} />
          ) : (
            <div className="db-mini selectable">
              <table>
                <thead><tr>{result.columns.map((name, i) => <th key={i} className={right[i] ? "is-number" : ""}>{name}</th>)}</tr></thead>
                <tbody>
                  {result.rows.slice(0, most).map((row, i) => (
                    <tr key={i}>{row.map((v, j) => <td key={j} className={`${right[j] ? "is-number" : ""}${v === null ? " is-null" : ""}`}>{v === null ? "NULL" : v.length > 200 ? v.slice(0, 200) + "…" : v}</td>)}</tr>
                  ))}
                </tbody>
              </table>
              {left > 0 && <small className="db-hint">{t("db.moreRows", { count: left })}</small>}
              {!result.rows.length && <small className="db-hint">{t("db.noResultRows")}</small>}
            </div>
          )}
        </div>
      )}
      <button className="db-res-sql" aria-expanded={open} onClick={() => setOpen(!open)}>
        <ChevronRight size={12} />
        <code className="ellipsis grow">{sql.replace(/\s+/g, " ")}</code>
        <small>{t("db.result", { count: result.rows.length, ms: result.elapsedMs })}{result.truncated && ` · ${t("db.limited")}`}</small>
      </button>
      {open && <pre className="selectable">{sql}</pre>}
      {open && report.parameterized && <small className="db-hint db-res-note">{t("db.parametersOmitted")}</small>}
    </article>
  );
}
