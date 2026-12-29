import { useState } from "react";
import { X } from "lucide-react";
import { errorMessage, useT } from "../../i18n";
import { targetAddress, type DatabaseAccess, type DatabaseActivity, type DatabaseApi, type DatabaseConnection, type DatabaseResult, type Decision } from "./api";
import { announce, tellFailure, useFailure, type Failure } from "./desk";
import { effectOf } from "./sql";

/** What an agent asks for, with the answers there are to it. In the chat, and on the page where no chat shows it. */
export function ApprovalCard({ db, project, task, agent, pending, entries, connection, onPreview, onDone }: {
  db: DatabaseApi;
  project: string;
  task: number;
  /** The one that asked: told to go on once the user agreed. */
  agent: number | null;
  pending: NonNullable<DatabaseActivity["pending"]>;
  entries: [DatabaseConnection, DatabaseAccess][];
  /** Chosen for a request that names none. */
  connection?: string;
  /** Shows which rows a write would change. */
  onPreview?(): void;
  onDone?(result: DatabaseResult | null): void;
}) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const failed = useFailure(task);
  const [picked, setPicked] = useState<string | null>(null);
  const target = entries.find(([c]) => c.id === (pending.connection ?? picked ?? connection)) ?? (pending.connection ? undefined : entries[0]);
  if (!target) return null;
  const [c, access] = target;
  const { operation } = pending;
  const resolve = async (decision: Decision) => {
    setBusy(true);
    tellFailure(task, null);
    try {
      const output = await db.resolve(project, task, c, pending.id, decision);
      // It asked and went on or stopped: nothing tells it that the answer is there.
      if (decision !== "deny" && agent !== null) void db.askAgent(task, agent, t("db.goOn")).catch(() => {});
      onDone?.("columns" in output ? output : null);
    } catch (e) {
      tellFailure(task, { task, request: pending.id, name: c.name, sql: operation?.sql ?? "", error: errorMessage(t, e) });
      // Tried and gone, or refused and still waiting: only the first is news for the agent.
      const waits = await db.activity(project, task).then((now) => now.pending?.id === pending.id, () => true);
      if (!waits && decision === "deny") tellFailure(task, null);
      if (!waits && decision === "once" && agent !== null) void db.askAgent(task, agent, t("db.wentWrong")).catch(() => {});
    } finally {
      announce();
      setBusy(false);
    }
  };
  return (
    <section className="db-approval selectable">
      <strong>{pending.write ? t("db.wantsWrite", { name: c.name }) : `${t(pending.connection ? "db.ask" : "db.tabAccess")} · ${c.name} · ${c.target.kind}`}</strong>
      <p>{targetAddress(c.target)}</p>
      {!pending.connection && entries.length > 1 && (
        <select className="db-select" aria-label={t("db.connections")} value={c.id} onChange={(e) => setPicked(e.target.value)}>
          {entries.map(([x]) => <option key={x.id} value={x.id}>{x.name}</option>)}
        </select>
      )}
      {pending.reason && <p>{pending.reason}</p>}
      {operation && (
        <pre>
          {operation.sql}
          {operation.paramsText !== "[]" && `\n${operation.paramsText}`}
        </pre>
      )}
      {failed?.request === pending.id && <p role="alert" className="db-error">{failed.error}</p>}
      <div className="db-actions">
        {pending.write && <button className="btn small" disabled={busy} onClick={() => void resolve("ask")}>{t("db.allowAsk")}</button>}
        {operation && (
          <button className="btn small" disabled={busy} onClick={() => void resolve("once")}>
            {t(pending.connection ? "db.executeWrite" : "db.once")}
          </button>
        )}
        {!pending.connection && !access && (
          <button className="btn small" disabled={busy} onClick={() => void resolve("read")}>
            {t("db.grantTask")}
          </button>
        )}
        {onPreview && pending.connection && operation?.paramsText === "[]" && effectOf(c.target.kind, operation.sql ?? "") && (
          <button className="btn small" disabled={busy} onClick={onPreview}>{t("db.previewWrite")}</button>
        )}
        <button className="btn small" disabled={busy} onClick={() => void resolve("deny")}>
          {t("chat.deny")}
        </button>
      </div>
    </section>
  );
}

/** What became of a request the user agreed to, when it failed: the request is gone, this stays until it is read. */
export function FailureNote({ failed }: { failed: Failure }) {
  const t = useT();
  return (
    <section className="db-approval is-failed selectable" role="alert">
      <div className="db-failed-head">
        <strong className="grow">{t("db.requestFailed", { name: failed.name })}</strong>
        <button className="icon-btn" title={t("voice.dismiss")} aria-label={t("voice.dismiss")} onClick={() => tellFailure(failed.task, null)}><X size={12} /></button>
      </div>
      {failed.sql && <pre>{failed.sql}</pre>}
      <p className="db-error">{failed.error}</p>
    </section>
  );
}
