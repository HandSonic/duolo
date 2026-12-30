import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Play, Sparkles, SquarePen, Star } from "lucide-react";
import { errorMessage, useT } from "../../i18n";
import { composing, kbd, matches } from "../../lib/platform";
import { PaneDivider, SqlEditor } from "../../ui";
import type { DatabaseConnection, DatabaseProposal } from "./api";
import { QUERY_LIMIT, version, type Report } from "./analysis";
import type { Catalog } from "./catalog";
import { ClientLibrary } from "./ClientLibrary";
import { useDatabase } from "./context";
import { diffLines } from "./diff";
import type { SqlDoc } from "./docs";
import { ResultView } from "./ResultView";
import { statementAt, writes } from "./sql";

/** A query: the editor over what it returned. ⌘↵ reads; a statement that changes data waits for ⌘⇧↵. */
export function SqlView({ doc, update, connection, connections, catalog, active, saved, onSave, onConnection, onReference, onFix, onAsk, onKeep, offer, onSettle, exportCsv }: {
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
  /** Hands the query to an agent, to change it. */
  onAsk?(sql: string, at: HTMLElement): void;
  onKeep?(report: Report): void;
  /** What an agent suggests in its place. */
  offer?: DatabaseProposal;
  /** The suggestion was taken or discarded. */
  onSettle(id: string): void;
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
  const running = useRef<symbol | null>(null);
  // Leaving a target discards reads, but a write may still be running when this tab returns.
  const pendingWrites = useRef(new Map<string, symbol>());
  const target = version(connection);
  useLayoutEffect(() => {
    running.current = pendingWrites.current.get(target) ?? null;
    setBusy(running.current !== null);
    setFailed(null);
    setAsking("");
    return () => { running.current = null; };
  }, [target]);
  const names = useMemo(() => ({ tables: (term: string) => catalog.tables(term), columns: (table: { schema: string; table: string }) => catalog.columns(table), write: catalog.write }), [catalog]);
  const current = statementAt(catalog.driver.kind, sql, Math.min(selection[0], sql.length), Math.min(selection[1], sql.length));
  const statement = current;
  const kept = saved.includes(statement);
  const lines = useMemo(() => offer && diffLines(sql, offer.sql), [offer, sql]);
  const offering = useRef(null as HTMLDivElement | null);
  // Its key works at once, unless the user is writing somewhere.
  useEffect(() => {
    if (active && document.activeElement === document.body) offering.current?.focus();
  }, [offer?.id, active]);
  const accept = () => {
    if (!offer) return;
    update({ sql: offer.sql });
    setSelection([offer.sql.length, offer.sql.length]);
    onSettle(offer.id);
    // What was said about the query it replaces.
    setAsking("");
    setFailed(null);
    // Only what the user would run with the same key: one statement that reads.
    if (!writes(offer.sql)) void run("query", statementAt(catalog.driver.kind, offer.sql, offer.sql.length, offer.sql.length));
  };

  const run = async (action: "query" | "execute", statement = current) => {
    if (!statement || running.current) return;
    if (action === "query" && writes(statement)) return setAsking(statement);
    const request = Symbol();
    running.current = request;
    if (action === "execute") pendingWrites.current.set(target, request);
    setBusy(true);
    setFailed(null);
    setAsking("");
    try {
      const result = await db.run(connection.id, { action, sql: statement });
      if (running.current === request) {
        update({ report: { id: crypto.randomUUID(), time: Date.now() / 1000, sql: statement, result, reusable: action === "query" } });
      }
      // It may have made, changed or dropped a table.
      if (action === "execute" && /^\s*(create|alter|drop|rename)\b/i.test(statement)) catalog.refresh();
    } catch (e) {
      if (running.current === request) setFailed({ sql: statement, error: errorMessage(t, e) });
    } finally {
      if (pendingWrites.current.get(target) === request) pendingWrites.current.delete(target);
      if (running.current === request) {
        running.current = null;
        setBusy(false);
      }
    }
  };
  return (
    <div
      className="db-doc"
      hidden={!active}
      onKeyDown={(e) => {
        if (composing(e.nativeEvent) || e.defaultPrevented) return;
        // The editor is out of sight behind a suggestion: no key may run what it holds.
        if (offer && matches(e.nativeEvent, "⌘⇧↵")) return e.preventDefault();
        if (offer && matches(e.nativeEvent, "⌘↵")) accept();
        else if (matches(e.nativeEvent, "⌘↵")) void run("query");
        else if (matches(e.nativeEvent, "⌘⇧↵")) void run("execute");
        else return;
        e.preventDefault();
      }}
    >
      {catalog.driver.client && active && <ClientLibrary driver={catalog.driver} quiet />}
      {offer && lines && (
        <div className="db-offer" role="group" aria-label={t("db.offer")} tabIndex={-1} ref={offering}>
          <div className="db-offer-head">
            <SquarePen size={14} strokeWidth={1.75} />
            <span className="grow ellipsis" title={offer.note}>{offer.note || t("db.offer")}</span>
            <button className="btn small" onClick={() => onSettle(offer.id)}>{t("db.discard")}</button>
            <button className="btn small primary" onClick={accept}>{t(writes(offer.sql) ? "db.accept" : "db.acceptRun")} <kbd>{kbd("⌘↵")}</kbd></button>
          </div>
          <pre className="db-diff selectable">{lines.map((l, i) => <span key={i} className={l.state === "added" ? "is-in" : l.state === "removed" ? "is-out" : ""}>{l.text || " "}{"\n"}</span>)}</pre>
        </div>
      )}
      <div className="db-editor" hidden={!!offer} style={{ flexBasis: `${height * 100}%` }}>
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
      {!offer && <PaneDivider vertical={false} onDrag={(d) => setHeight((h) => Math.min(0.8, Math.max(0.12, h + d)))} onEven={() => setHeight(0.5)} />}
      <div className="db-runbar" hidden={!!offer}>
        <button className="btn small primary" disabled={busy || !statement} title={t("db.runHint")} onClick={() => void run("query")}>
          <Play size={11} strokeWidth={2} />
          {t("db.run")} <kbd>{kbd("⌘↵")}</kbd>
        </button>
        <select className="db-select" aria-label={t("db.connections")} value={connection.id} onChange={(e) => onConnection(e.target.value)}>
          {connections.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
        {selection[0] !== selection[1] && <small className="db-hint ellipsis">{t("db.selectionHint")}</small>}
        <span className="grow" />
        {onAsk && (
          <button className="btn small" disabled={!sql.trim() || sql.length > QUERY_LIMIT} onClick={(e) => onAsk(sql, e.currentTarget)}>
            <Sparkles size={12} strokeWidth={1.75} />
            {t("db.agentEdit")}
          </button>
        )}
        {busy && <small className="db-hint">{t("common.pleaseWait")}</small>}
        <button className={`icon-btn${kept ? " strong" : ""}`} disabled={!statement} title={t(kept ? "db.unpin" : "db.pin")} aria-label={t(kept ? "db.unpin" : "db.pin")} aria-pressed={kept} onClick={() => void onSave(statement, !kept)}>
          <Star size={14} strokeWidth={1.75} fill={kept ? "currentColor" : "none"} />
        </button>
      </div>
      {asking && !offer && (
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
        <ResultView connection={connection} report={report} onChange={(next) => update({ report: next })} onReference={onReference} onKeep={onKeep} exportCsv={exportCsv} />
      ) : (
        !asking && <div className="db-empty">{t("db.emptyResult")}</div>
      )}
    </div>
  );
}
