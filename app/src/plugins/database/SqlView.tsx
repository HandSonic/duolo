import { useMemo, useRef, useState } from "react";
import { Play, Star } from "lucide-react";
import { errorMessage, useT } from "../../i18n";
import { composing, kbd, matches } from "../../lib/platform";
import { PaneDivider, SqlEditor } from "../../ui";
import type { DatabaseConnection } from "./api";
import type { Report } from "./analysis";
import type { Catalog } from "./catalog";
import { ClientLibrary } from "./ClientLibrary";
import { useDatabase } from "./context";
import type { SqlDoc } from "./docs";
import { ResultView } from "./ResultView";
import { statementAt, writes } from "./sql";

/** A query: the editor over what it returned. ⌘↵ reads; a statement that changes data waits for ⌘⇧↵. */
export function SqlView({ doc, update, connection, connections, catalog, active, saved, onSave, onConnection, onReference, onFix, exportCsv }: {
  doc: SqlDoc;
  update(patch: Partial<SqlDoc>): void;
  connection: DatabaseConnection;
  connections: DatabaseConnection[];
  catalog: Catalog;
  active: boolean;
  saved: string[];
  onSave(sql: string, saved: boolean): Promise<void>;
  onConnection(id: string): void;
  onReference?(report: Report, at: HTMLElement): void;
  /** Hands a statement that failed to an agent. */
  onFix?(sql: string, error: string, at: HTMLElement): void;
  exportCsv(data: string): Promise<void>;
}) {
  const db = useDatabase();
  const t = useT();
  const { sql, report } = doc;
  const [selection, setSelection] = useState<[number, number]>([sql.length, sql.length]);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<{ sql: string; error: string } | null>(null);
  /** A statement that changes data, waiting to be run as one. */
  const [asking, setAsking] = useState("");
  const [height, setHeight] = useState(0.38);
  const running = useRef(false);
  const names = useMemo(() => ({ tables: (term: string) => catalog.tables(term), columns: (table: { schema: string; table: string }) => catalog.columns(table), write: catalog.write }), [catalog]);
  const statement = statementAt(catalog.driver.kind, sql, Math.min(selection[0], sql.length), Math.min(selection[1], sql.length));
  const kept = saved.includes(statement);

  const run = async (action: "query" | "execute") => {
    if (!statement || running.current) return;
    if (action === "query" && writes(statement)) return setAsking(statement);
    running.current = true;
    setBusy(true);
    setFailed(null);
    setAsking("");
    try {
      const result = await db.run(connection.id, { action, sql: statement });
      update({ report: { id: crypto.randomUUID(), time: Date.now() / 1000, sql: statement, result, reusable: action === "query" } });
      // It may have made, changed or dropped a table.
      if (action === "execute" && /^\s*(create|alter|drop|rename)\b/i.test(statement)) catalog.refresh();
    } catch (e) {
      setFailed({ sql: statement, error: errorMessage(t, e) });
    } finally {
      running.current = false;
      setBusy(false);
    }
  };
  return (
    <div
      className="db-doc"
      hidden={!active}
      onKeyDown={(e) => {
        if (composing(e.nativeEvent) || e.defaultPrevented) return;
        if (matches(e.nativeEvent, "⌘↵")) void run("query");
        else if (matches(e.nativeEvent, "⌘⇧↵")) void run("execute");
        else return;
        e.preventDefault();
      }}
    >
      {catalog.driver.client && active && <ClientLibrary driver={catalog.driver} quiet />}
      <div className="db-editor" style={{ flexBasis: `${height * 100}%` }}>
        <SqlEditor
          value={sql}
          dialect={catalog.driver.kind}
          names={names}
          label="SQL"
          placeholder={t("db.sqlPlaceholder", { keys: kbd("⌘↵") })}
          focus={active}
          onChange={(value) => update({ sql: value })}
          onSelect={(from, to) => setSelection([from, to])}
          onRun={() => void run("query")}
          onExecute={() => void run("execute")}
        />
      </div>
      <PaneDivider vertical={false} onDrag={(d) => setHeight((h) => Math.min(0.8, Math.max(0.12, h + d)))} onEven={() => setHeight(0.5)} />
      <div className="db-runbar">
        <button className="btn small primary" disabled={busy || !statement} title={t("db.runHint")} onClick={() => void run("query")}>
          <Play size={11} strokeWidth={2} />
          {t("db.run")} <kbd>{kbd("⌘↵")}</kbd>
        </button>
        <select className="db-select" aria-label={t("db.connections")} value={connection.id} onChange={(e) => onConnection(e.target.value)}>
          {connections.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
        {selection[0] !== selection[1] && <small className="db-hint ellipsis">{t("db.selectionHint")}</small>}
        <span className="grow" />
        {busy && <small className="db-hint">{t("common.pleaseWait")}</small>}
        <button className={`icon-btn${kept ? " strong" : ""}`} disabled={!statement} title={t(kept ? "db.unpin" : "db.pin")} aria-label={t(kept ? "db.unpin" : "db.pin")} aria-pressed={kept} onClick={() => void onSave(statement, !kept)}>
          <Star size={14} strokeWidth={1.75} fill={kept ? "currentColor" : "none"} />
        </button>
      </div>
      {asking && (
        <div className="db-message" role="alert">
          <span className="grow">{t("db.changesData", { name: connection.name })}</span>
          <button className="btn small" onClick={() => setAsking("")}>{t("common.cancel")}</button>
          <button className="btn small primary" disabled={asking !== statement} onClick={() => void run("execute")}>
            {t("db.executeWrite")} <kbd>{kbd("⌘⇧↵")}</kbd>
          </button>
        </div>
      )}
      {failed ? (
        <div className="db-message is-bad" role="alert">
          <span className="grow selectable">{failed.error}</span>
          {onFix && <button className="btn small" onClick={(e) => onFix(failed.sql, failed.error, e.currentTarget)}>{t("db.askFix")}</button>}
        </div>
      ) : report ? (
        <ResultView connection={connection} report={report} onChange={(next) => update({ report: next })} onReference={onReference} exportCsv={exportCsv} />
      ) : (
        !asking && <div className="db-empty">{t("db.emptyResult")}</div>
      )}
    </div>
  );
}
