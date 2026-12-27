import { useEffect, useMemo, useState } from "react";
import { Eye } from "lucide-react";
import { errorMessage, useT } from "../../i18n";
import type { DatabaseConnection, DatabaseResult } from "./api";
import { useDatabase } from "./context";
import type { PreviewDoc } from "./docs";
import { effectOf } from "./sql";

/** The rows a write waiting for the user would change, as they are and as they would be. Reads them, writes nothing.
 *  `waiting`: null while it isn't known, as when the page covers the task. */
export function PreviewView({ doc, connection, waiting }: { doc: PreviewDoc; connection: DatabaseConnection; waiting: boolean | null }) {
  const db = useDatabase();
  const t = useT();
  const effect = useMemo(() => effectOf(connection.target.kind, doc.sql), [connection.target.kind, doc.sql]);
  const [result, setResult] = useState<DatabaseResult | null>(null);
  const [error, setError] = useState("");
  const settled = waiting === false;
  // Not once it ran: the rows are no longer those it found. Those read before stay.
  useEffect(() => {
    if (!effect || settled || result) return;
    let live = true;
    db.run(connection.id, { action: "query", sql: effect.sql, offset: 0 }).then(
      (r) => live && setResult(r),
      (e) => live && setError(errorMessage(t, e)),
    );
    return () => {
      live = false;
    };
  }, [db, connection.id, effect, settled]);
  if (!effect || error || !result) return <div className="db-empty">{error || t(effect && !settled ? "common.pleaseWait" : "db.previewSettled")}</div>;
  const changes = new Map(effect.set.map(({ column, value }) => [result.columns.findIndex((c) => c.toLowerCase() === column.toLowerCase()), value]));
  // Changed columns right after the first, which tells which row it is.
  const order = result.columns.map((_, i) => i).sort((a, b) => Number(b === 0) - Number(a === 0) || Number(changes.has(b)) - Number(changes.has(a)) || a - b);
  const show = (v: string | null) => (v === null ? "NULL" : v);
  return (
    <div className="db-doc">
      <div className="db-strip db-previewing">
        <Eye size={14} strokeWidth={1.75} />
        <span className="grow">
          {settled ? t("db.previewSettled") : !result.rows.length ? t("db.previewNone") : t(effect.removes ? "db.previewRemoves" : "db.previewChanges", { count: result.rows.length, more: result.truncated ? "+" : "" })}
        </span>
      </div>
      <pre className="db-review is-top selectable">{doc.sql}</pre>
      <div className="db-grid">
        <table>
          <thead><tr>{order.map((i) => <th key={i}><button disabled>{result.columns[i]}</button></th>)}<th className="db-fill" /></tr></thead>
          <tbody>
            {result.rows.map((row, r) => (
              <tr key={r} className={effect.removes ? "is-removed" : ""}>
                {order.map((i) => {
                  const next = changes.get(i);
                  const same = !changes.has(i) || next === row[i];
                  return <td key={i} className={same ? (row[i] === null ? "is-null" : "") : "is-changed"}>{same ? show(row[i]) : <><s>{show(row[i])}</s> {show(next!)}</>}</td>;
                })}
                <td className="db-fill" />
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
