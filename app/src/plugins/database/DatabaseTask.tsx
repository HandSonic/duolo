import { useEffect, useMemo } from "react";
import { useT } from "../../i18n";
import type { ContextChoice, PluginTaskProps } from "../../ui";
import { LEVELS } from "./Access";
import { databaseApi } from "./api";
import { connectionRef, SOURCE, time, resultRef, version } from "./analysis";
import { kept } from "./docs";
import { readReport, useDatabaseActivity } from "./useDatabaseActivity";

/** Draws nothing: publishes what a task can refer to (connections, tables, results) and what its agent did, for the
 *  composer. The database page itself is beside the task (Workspace). */
export function DatabaseTask({ ctx, project, task, activityRevision, onSource }: PluginTaskProps) {
  const t = useT();
  const db = useMemo(() => databaseApi(ctx), [ctx]);
  const { entries, listError, activity } = useDatabaseActivity(db, project, task, activityRevision);
  const { pending, records } = activity;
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
    onSource({
      ...resources,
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
  }, [entries, listError, db, project, task, pending, records, onSource, t]);
  return null;
}
