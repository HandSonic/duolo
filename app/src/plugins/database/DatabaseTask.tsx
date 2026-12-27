import { useCallback, useEffect, useMemo, type ComponentProps } from "react";
import { useT } from "../../i18n";
import type { ChatCard, ContextChoice, PluginTaskProps } from "../../ui";
import { LEVELS } from "./Access";
import { AccessControl } from "./AccessControl";
import { databaseApi, type DatabaseAccess } from "./api";
import { ApprovalCard, FailureNote } from "./ApprovalCard";
import { ChatOffer, ChatResult } from "./ChatResult";
import { announce, deskNow, tell, useFailure, type Failure, type Place } from "./desk";
import { connectionRef, SOURCE, time, resultRef, version } from "./analysis";
import { kept } from "./docs";
import { readReport, useDatabaseActivity } from "./useDatabaseActivity";

/** The chat has it: the page beside leaves it to the chat. */
function useInChat(task: number) {
  useEffect(() => {
    tell({ chats: [...deskNow().chats, task] });
    return () => tell({ chats: deskNow().chats.filter((x) => x !== task) });
  }, [task]);
}
function ChatAsk(props: ComponentProps<typeof ApprovalCard>) {
  useInChat(props.task);
  return <ApprovalCard {...props} />;
}
function ChatFailure({ failed }: { failed: Failure }) {
  useInChat(failed.task);
  return <FailureNote failed={failed} />;
}

/** Draws nothing itself: publishes what a task can refer to (connections, tables, results), what its agent did and
 *  asks, and what it may use, for the chat and the composer. The database page is beside the task (Workspace). */
export function DatabaseTask({ ctx, project, task, agent, activityRevision, onSource, onManage }: PluginTaskProps) {
  const t = useT();
  const db = useMemo(() => databaseApi(ctx), [ctx]);
  const { entries, listError, activity } = useDatabaseActivity(db, project, task, activityRevision);
  const { pending, records, proposals } = activity;
  const failed = useFailure(task);
  const onShow = useCallback(
    (place: Place) => {
      tell({ wanted: { task, place } });
      if (deskNow().beside !== task) onManage();
    },
    [task, onManage],
  );
  const grant = useCallback(
    async (id: string, level: DatabaseAccess) => {
      try {
        const answers = level && pending && !pending.connection ? pending.id : undefined;
        await db.grant(project, task, id, level, answers);
        if (answers && agent !== null) void db.askAgent(task, agent, t("db.goOn")).catch(() => {});
      } finally {
        announce();
      }
    },
    [db, project, task, agent, pending, t],
  );
  useEffect(() => {
    const resources = { source: SOURCE, versions: entries.map(([c]) => version(c)) };
    if (listError) return onSource({ ...resources, unavailable: listError, activity: t("setup.retry") });
    if (!entries.length) return onSource(null);
    const latest = records.find((item) => item.available);
    const latestName = entries.find(([c]) => c.id === latest?.connection)?.[0].name;
    const choices: ContextChoice[] = [];
    for (const [conn, access] of entries) {
      choices.push({ ...connectionRef(conn), label: `${conn.name} · ${conn.target.kind} · ${t(LEVELS.find(([v]) => v === access)![1])}` });
      const page = async (search: string, offset = 0): Promise<ContextChoice[]> => {
        const result = await db.run(conn.id, { action: "schema", search, offset });
        const items: ContextChoice[] = result.rows.map(([schema, table]) => connectionRef(conn, { schema: schema ?? "", table: table ?? "" }));
        if (result.truncated && result.rows.length)
          items.push({
            label: t("common.more"),
            load: () => page(search, offset + result.rows.length),
            search: (term) => page(term),
            more: true,
          });
        return items;
      };
      choices.push({ label: `${conn.name} · ${t("db.tabSchema")}`, load: () => page(""), search: (term) => page(term) });
      for (const item of records.filter((r) => r.connection === conn.id && r.available).slice(0, 5))
        choices.push({
          label: `${conn.name} · ${time(item.record.time)} · ${item.record.sql.slice(0, 60)}`,
          load: async () => [resultRef(t, conn, await readReport(db, project, task, item, t("db.expired")))],
        });
    }
    /** What the user's own queries on the page show now. */
    const own = () =>
      kept.docs.flatMap((doc) => {
        const conn = doc.kind === "sql" && doc.report?.result.columns.length ? entries.find(([c]) => c.id === doc.connection)?.[0] : undefined;
        return conn && doc.kind === "sql" ? [resultRef(t, conn, doc.report!)] : [];
      });
    const nameOf = (id: string) => entries.find(([c]) => c.id === id)?.[0].name ?? "";
    const cards: ChatCard[] = [
      ...records
        .filter((r) => r.record.success && r.record.action !== "schema")
        .map((item) => ({ id: item.record.id, at: item.record.at ?? item.record.time * 1000, body: <ChatResult db={db} project={project} item={item} name={nameOf(item.connection)} onShow={onShow} /> })),
      ...(proposals ?? []).map((offer) => ({ id: offer.id, at: offer.at, body: <ChatOffer offer={offer} onShow={onShow} /> })),
    ];
    onSource({
      ...resources,
      cards,
      asking: pending ? <ChatAsk key={pending.id} db={db} project={project} task={task} agent={agent} pending={pending} entries={entries} onPreview={() => onShow({ kind: "preview" })} /> : failed ? <ChatFailure failed={failed} /> : undefined,
      control: <AccessControl entries={entries} onGrant={grant} onManage={onManage} />,
      suggestions: choices,
      activity: pending
        ? t("status.needs_input")
        : records[0]?.available && latestName
          ? [latestName, t("db.result", { count: records[0].rows ?? 0, ms: records[0].elapsedMs ?? 0 })].join(" · ")
          : records.length
            ? t("db.activity", { n: records.length })
            : undefined,
      attention: !!pending,
      choices: async () => [...own(), ...choices],
    });
  }, [entries, listError, db, project, task, agent, pending, failed, records, proposals, onSource, onShow, onManage, grant, t]);
  return null;
}
