import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { MessageSquareText, Rows3, RotateCw, SquareTerminal, X } from "lucide-react";
import { errorMessage, useT } from "../../i18n";
import { time, type Report } from "./analysis";
import type { DatabaseLibraryEntry } from "./api";
import { useDatabase } from "./context";
import { showInChat, tell, useDesk } from "./desk";
import type { AnalysisDoc, Block } from "./docs";
import { ResultBlock, titleOf } from "./ResultBlock";
import { ResultView } from "./ResultView";
import { useReport, type Activity } from "./useDatabaseActivity";

/** Everything read in one conversation on one page, in the order it was read: what the agent queried, and what the user
 *  put there. */
export function AnalysisView({ doc, project, records, connections, versions, asking, onAdd, onChange, onQuery, onReference, exportCsv }: {
  doc: AnalysisDoc;
  project: string | null;
  /** What the agent did, while its task is in view. */
  records: Activity[];
  connections: DatabaseLibraryEntry[];
  versions: Map<string, string>;
  /** Whether the chat is beside, to show where a result came up. */
  asking: boolean;
  onAdd(blocks: Block[]): void;
  onChange(update: (blocks: Block[]) => Block[]): void;
  onQuery(connection: string, sql: string): void;
  onReference(connection: string): ((report: Report, at: HTMLElement) => void) | undefined;
  exportCsv(data: string): Promise<void>;
}) {
  const db = useDatabase();
  const t = useT();
  const { hot } = useDesk();
  const box = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState(() => new WeakMap<Block, string>());
  const blocks = doc.blocks.filter((b) => versions.get(b.connection) === b.version);
  const reading = records.filter((r) => r.available && r.record.action !== "schema" && !doc.gone.includes(r.record.id) && !doc.blocks.some((b) => b.id === r.record.id));
  // Follows what comes in while the last one is in view.
  const last = useRef(true);
  useLayoutEffect(() => {
    if (last.current && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [blocks.length]);
  const reusable = blocks.filter((b) => b.report.reusable);
  const again = async () => {
    setBusy(true);
    // Paging or adding the same query again replaces the block but can reuse its id.
    const next = new Map<Block, Report>();
    const failed = new WeakMap<Block, string>();
    // One after the other: a page of queries at once is a load no one asked for.
    for (const b of reusable) {
      try {
        const result = await db.run(b.connection, { action: "query", sql: b.report.sql, offset: 0 });
        next.set(b, { ...b.report, result, time: Date.now() / 1000, selected: undefined, starts: undefined });
      } catch (e) {
        failed.set(b, errorMessage(t, e));
      }
    }
    setErrors(failed);
    setBusy(false);
    onChange((now) => now.map((b) => {
      const report = next.get(b);
      return report ? { ...b, report } : b;
    }));
  };
  return (
    <div className="db-doc">
      {blocks.length > 0 && (
        <div className="db-runbar">
          <span className="db-hint">{t("db.analysisCount", { count: blocks.length })}</span>
          <span className="grow" />
          <button className="btn small" disabled={busy || !reusable.length} onClick={() => void again()}>
            <RotateCw size={12} strokeWidth={1.75} />
            {t(busy ? "common.pleaseWait" : "db.runAgain")}
          </button>
        </div>
      )}
      <div className="db-analysis" ref={box} onScroll={(e) => { const el = e.currentTarget; last.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60; }}>
        {blocks.map((b) => (
          <PageBlock key={b.id} block={b} hot={hot === b.id} error={errors.get(b)} name={connections.find((c) => c.id === b.connection)}
            onChat={asking && !b.mine ? () => showInChat(b.id) : undefined}
            onQuery={b.report.reusable ? () => onQuery(b.connection, b.report.sql) : undefined}
            onRemove={() => onChange((now) => now.filter((x) => x.id !== b.id))}
            onChange={(report) => onChange((now) => now.map((x) => (x.id === b.id ? { ...x, report } : x)))}
            onReference={onReference(b.connection)} exportCsv={exportCsv} />
        ))}
        {reading.map((item) => <Reading key={item.record.id} item={item} project={project} version={versions.get(item.connection)} onRead={(b) => onAdd([b])} />)}
        {!blocks.length && !reading.length && <div className="db-empty">{t("db.analysisEmpty")}</div>}
      </div>
    </div>
  );
}

/** Fetches a result the page doesn't have yet. */
function Reading({ item, project, version, onRead }: { item: Activity; project: string | null; version?: string; onRead(block: Block): void }) {
  const db = useDatabase();
  const { report, error } = useReport(db, project, item);
  const { record } = item;
  const t = useT();
  useEffect(() => {
    if (!report || !version || !report.result.columns.length) return;
    onRead({ id: record.id, connection: item.connection, version, title: titleOf(record.sql, record.title), measure: record.measure, at: record.at ?? record.time * 1000, report });
  }, [report, version]);
  return report ? null : <small className={`db-hint${error ? " is-bad" : ""}`}>{error || t("common.pleaseWait")}</small>;
}

function PageBlock({ block: b, name, hot, error, onChat, onQuery, onRemove, onChange, onReference, exportCsv }: {
  block: Block;
  name?: DatabaseLibraryEntry;
  hot: boolean;
  error?: string;
  onChat?(): void;
  onQuery?(): void;
  onRemove(): void;
  onChange(report: Report): void;
  onReference?(report: Report, at: HTMLElement): void;
  exportCsv(data: string): Promise<void>;
}) {
  const t = useT();
  const [wide, setWide] = useState(false);
  if (!name) return null;
  const tool = (label: "db.showInChat" | "db.openQuery" | "db.wide" | "db.takeOut", Icon: typeof X, run: () => void, on?: boolean) => (
    <button className={`icon-btn${on ? " strong" : ""}`} title={t(label)} aria-label={t(label)} aria-pressed={on} onClick={run}><Icon size={14} strokeWidth={1.75} /></button>
  );
  return (
    <div onPointerEnter={() => onChat && tell({ hot: b.id })} onPointerLeave={() => onChat && tell({ hot: null })}>
      <ResultBlock id={b.id} title={b.title} measure={b.measure} report={b.report} most={8} hot={hot} place="page"
        source={`${b.mine ? t("db.fromYou") : name.name} · ${time(b.report.time)}`}
        tools={<>
          {onChat && tool("db.showInChat", MessageSquareText, onChat)}
          {tool("db.wide", Rows3, () => setWide(!wide), wide)}
          {onQuery && tool("db.openQuery", SquareTerminal, onQuery)}
          {tool("db.takeOut", X, onRemove)}
        </>}>
        {wide ? (
          <div className="db-res-wide">
            <ResultView connection={name} report={b.report} live onChange={onChange} onReference={onReference} exportCsv={exportCsv} />
          </div>
        ) : undefined}
      </ResultBlock>
      {error && <p role="alert" className="db-error">{error}</p>}
    </div>
  );
}
