import { useCallback, useEffect, useState } from "react";
import { errorMessage, useT } from "../../i18n";
import { stamped, type Report } from "./analysis";
import type { DatabaseApi, DatabaseActivity, DatabaseAccess, DatabaseConnection } from "./api";

type Entries = [DatabaseConnection, DatabaseAccess][];
const NOTHING: DatabaseActivity = { pending: null, records: [] };
export type Activity = DatabaseActivity["records"][number];

/** What a task may do with its project's connections, and what its agent did or asks for. Nothing without a task. */
export function useDatabaseActivity(db: DatabaseApi, project: string | null, task: number | null, activityRevision: number) {
  const t = useT();
  const [state, setState] = useState<{ task: number | null; entries: Entries }>({ task: null, entries: [] });
  const [listError, setListError] = useState("");
  const [activity, setActivity] = useState<{ task: number | null; value: DatabaseActivity }>({ task: null, value: NOTHING });
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision((v) => v + 1), []);

  // Any change: a connection may be linked to several projects, and the page for every connection changes any of
  // them. Only the user's own changes send it, so refreshing each time costs little.
  useEffect(() => {
    window.addEventListener("duolo:connections-changed", refresh);
    return () => window.removeEventListener("duolo:connections-changed", refresh);
  }, [refresh]);
  useEffect(() => {
    if (project === null || task === null) return;
    let live = true;
    db.list(project, task).then(
      (list) => {
        if (!live) return;
        setListError("");
        setState({ task, entries: list.map(([c, access]) => [stamped(c), access]) });
      },
      // Only a successful list can establish that a connection was retired.
      (e) => live && setListError(errorMessage(t, e)),
    );
    return () => {
      live = false;
    };
  }, [db, task, project, revision, t]);
  const { entries } = state;
  useEffect(() => {
    if (listError || project === null || task === null || state.task !== task) return;
    if (!entries.length) return setActivity({ task, value: NOTHING });
    let live = true;
    let timer: number | undefined;
    async function update() {
      try {
        const next = await db.activity(project!, task!);
        if (!live) return;
        setActivity({ task, value: next });
        if (next.pending && next.expiresInMs != null) timer = window.setTimeout(update, next.expiresInMs + 100);
      } catch {
        // Asked again with the next activity; a connection that doesn't work says so where it is used.
      }
    }
    void update();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [db, state, entries, project, task, activityRevision, listError]);
  const known = task !== null && state.task === task;
  return {
    entries: known ? entries : NO_ENTRIES,
    listError,
    activity: task !== null && activity.task === task ? activity.value : NOTHING,
    /** Whether the task's activity is known. */
    ready: task !== null && activity.task === task,
    refresh,
  };
}
const NO_ENTRIES: Entries = [];

const reports = new Map<string, Report>();
/** A result an agent read, asked for once while it is on screen somewhere. */
export function useReport(db: DatabaseApi, project: string | null, item: Activity): { report: Report | null; error: string } {
  const t = useT();
  const { id, task } = item.record;
  const [state, setState] = useState<{ id: string; report: Report | null; error: string }>({ id, report: reports.get(id) ?? null, error: "" });
  const known = state.id === id ? state : { id, report: reports.get(id) ?? null, error: "" };
  useEffect(() => {
    if (known.report || project === null || task === null) return;
    let live = true;
    readReport(db, project, task, item, t("db.expired")).then(
      (report) => {
        reports.set(id, report);
        if (reports.size > 40) reports.delete(reports.keys().next().value!);
        if (live) setState({ id, report, error: "" });
      },
      (e) => live && setState({ id, report: null, error: errorMessage(t, e) }),
    );
    return () => {
      live = false;
    };
  }, [db, project, task, id, t]);
  return known;
}

/** The rows an agent read, while they are kept. */
export async function readReport(db: DatabaseApi, project: string, task: number, { record }: Activity, expired: string): Promise<Report> {
  const result = await db.snapshot(project, task, record.id);
  if (!result) throw new Error(expired);
  return {
    id: record.id,
    time: record.time,
    sql: record.sql,
    result,
    reusable: record.action === "query" && record.complete && !record.parameterized,
    incompleteSql: !record.complete,
    parameterized: record.parameterized,
  };
}
