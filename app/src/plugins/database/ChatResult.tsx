import { ArrowUpRight, BarChart3, Pencil, SquarePen, Table2 } from "lucide-react";
import { useT } from "../../i18n";
import type { DatabaseApi, DatabaseProposal } from "./api";
import { time } from "./analysis";
import { tell, useDesk, type Place } from "./desk";
import { kept } from "./docs";
import { ResultBlock, titleOf } from "./ResultBlock";
import { shapeOf } from "./shape";
import { useReport, type Activity } from "./useDatabaseActivity";

/** A result where it came up in the chat: one line while the page beside shows it, whole when there is no page. */
export function ChatResult({ db, project, item, name, onShow }: { db: DatabaseApi; project: string; item: Activity; name: string; onShow(place: Place): void }) {
  const t = useT();
  const { beside, hot } = useDesk();
  const { record } = item;
  const { id, task } = record;
  const { report } = useReport(db, item.available ? project : null, item);
  const title = titleOf(record.sql, record.title);
  // A write, or rows no longer kept that the page never had: nothing there to go to.
  const there = record.action === "query" && (item.available || kept.docs.some((d) => d.kind === "analysis" && d.blocks.some((b) => b.id === id)));
  const show = there ? () => onShow({ kind: "result", id }) : undefined;
  const shape = report && shapeOf(report.result, record.measure);
  // What it only looked up on the way stays a line; what it named, or what makes a chart, is an answer.
  if (report && report.result.columns.length > 0 && beside !== task && (record.title || shape))
    return (
      <ResultBlock id={id} title={title} measure={record.measure} report={report} most={6} hot={hot === id} place="chat" source={`${name} · ${time(record.time)}`}
        tools={show && <button className="icon-btn" title={t("db.showOnPage")} aria-label={t("db.showOnPage")} onClick={show}><ArrowUpRight size={14} strokeWidth={1.75} /></button>} />
    );
  const Icon = record.action === "execute" ? Pencil : shape ? BarChart3 : Table2;
  const affected = report?.result.affected;
  const line = (
    <>
      <Icon size={13} strokeWidth={1.75} />
      <span className="ellipsis">{title}</span>
      <small>{affected != null ? t("db.affected", { count: affected }) : item.available ? t("db.result", { count: item.rows ?? 0, ms: item.elapsedMs ?? 0 }) : time(record.time)}</small>
    </>
  );
  if (!show) return <span className="db-line" data-db-card={id} title={record.sql}>{line}</span>;
  return (
    <button className={`db-line${hot === id ? " is-hot" : ""}`} data-db-card={id} title={record.sql} onClick={show}
      onPointerEnter={() => tell({ hot: id })} onPointerLeave={() => tell({ hot: null })}>
      {line}
    </button>
  );
}

/** A query the agent suggests, on the way to where it is compared and accepted. */
export function ChatOffer({ offer, onShow }: { offer: DatabaseProposal; onShow(place: Place): void }) {
  const t = useT();
  return (
    <button className="db-line" title={offer.sql} onClick={() => onShow({ kind: "offer", id: offer.id })}>
      <SquarePen size={13} strokeWidth={1.75} />
      <span className="ellipsis">{offer.note || t(offer.query ? "db.offer" : "db.offerNew")}</span>
      <small className="db-go">{t("db.seeChange")}</small>
    </button>
  );
}
