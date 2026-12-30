import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Check, ChartColumn, ChevronDown, Columns2, Database, Eye, History, Maximize2, PanelLeft, PanelRightClose, Plus, Settings2, SquarePen, SquareTerminal, Table2, X } from "lucide-react";
import { errorMessage, useI18n, useT } from "../../i18n";
import { composing, kbd, matches } from "../../lib/platform";
import { ContextMenu, Popover, type MenuEntry, type PageAsk, type PluginPageProps, type Reference } from "../../ui";
import "./database.css";
import { AccessPane, ago, LEVELS } from "./Access";
import { databaseApi, targetAddress, type DatabaseAccess, type DatabaseActivity, type DatabaseConnection, type DatabaseDriver, type DatabaseLibraryEntry, type DatabaseProposal, type DatabaseRecord, type DatabaseResult } from "./api";
import { AnalysisView } from "./AnalysisPage";
import { ApprovalCard, FailureNote } from "./ApprovalCard";
import { AskBar, type AskTarget } from "./AskBar";
import { clip, connectionRef, queryRef, resultRef, SOURCE, stamped, version, type Report } from "./analysis";
import { Catalog } from "./catalog";
import { AgentOfTask } from "./ClientLibrary";
import { Connect } from "./Connect";
import { Db, useDatabase } from "./context";
import { announce, flash, tell, useDesk, useFailure } from "./desk";
import { addBlocks, analysisId, change, changeBlocks, close, keep, kept, show, tableDoc, type Block, type Doc, type HistoryDoc, type Open } from "./docs";
import { PreviewView } from "./Preview";
import { QuickOpen } from "./QuickOpen";
import { Rail } from "./Rail";
import { titleOf } from "./ResultBlock";
import { countEdits, type Filter, type TableName } from "./sql";
import { SqlView } from "./SqlView";
import { TableView } from "./TableView";
import { Dot, Tree } from "./Tree";
import { useDatabaseActivity, type Activity } from "./useDatabaseActivity";

/** Narrower than this the tables open over the work instead of beside it. */
const NARROW = 800;
const ICONS = { table: Table2, sql: SquareTerminal, analysis: ChartColumn, preview: Eye, settings: Settings2, history: History, add: Plus } as const;

/** The saved queries of a connection, the same in every part of the window. */
function useSaved(ctx: PluginPageProps["ctx"], connection: string, onError: (e: unknown) => void) {
  const key = "saved/" + connection;
  const [saved, setSaved] = useState<{ key: string; list: string[] }>({ key: "", list: [] });
  const [revision, refresh] = useState(0);
  useEffect(() => {
    const changed = (e: Event) => (e as CustomEvent<string>).detail === key && refresh((v) => v + 1);
    window.addEventListener("duolo:saved-queries-changed", changed);
    return () => window.removeEventListener("duolo:saved-queries-changed", changed);
  }, [key]);
  useEffect(() => {
    if (!connection) return;
    let live = true;
    ctx.call<{ value: unknown }>("storage/get", { key }).then(
      ({ value }) => live && setSaved({ key, list: Array.isArray(value) ? value.filter((x) => typeof x === "string") : [] }),
      (e) => live && onError(e),
    );
    return () => {
      live = false;
    };
  }, [ctx, connection, key, revision, onError]);
  const save = async (sql: string, on: boolean) => {
    try {
      await databaseApi(ctx).setSavedQuery(connection, sql, on);
      window.dispatchEvent(new CustomEvent("duolo:saved-queries-changed", { detail: key }));
    } catch (e) {
      onError(e);
    }
  };
  return { saved: saved.key === key ? saved.list : [], save };
}

/** The database page: every connection with its tables on the left, what is open in tabs on the right. It covers the
 *  main area, or stands beside a task: then it also shows what the task may do and what its agent asks for. Folded away it is a
 *  strip at the edge, everything in it as it was left. */
export function Workspace(props: PluginPageProps) {
  const { ctx, project, projects, task, beside, folded, activityRevision, opened, exportCsv, onReference, onAsk, onFocusTask, onExpand, onFold, onClose } = props;
  const t = useT();
  const db = useMemo(() => databaseApi(ctx), [ctx]);
  const [state, setState] = useState<Open>(kept);
  useEffect(() => keep(state), [state]);
  const [drivers, setDrivers] = useState<DatabaseDriver[]>([]);
  const [library, setLibrary] = useState<DatabaseLibraryEntry[] | null>(null);
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState("");
  /** Why the connections couldn't be read: goes away once they are. */
  const [loadError, setLoadError] = useState("");
  const onError = useCallback((e: unknown) => setError(errorMessage(t, e)), [t]);
  const [wrote, setWrote] = useState("");
  useEffect(() => setWrote(""), [task]);
  const [quick, setQuick] = useState(false);
  const [levels, setLevels] = useState(false);
  const [drawer, setDrawer] = useState(false);
  const [narrow, setNarrow] = useState(false);
  const [closing, setClosing] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; entries: MenuEntry[] } | null>(null);
  const [tools, setTools] = useState<HTMLElement | null>(null);
  /** When the results of each task were last in view: later ones are new. */
  const [seen, setSeen] = useState<Record<number, number>>({});
  const desk = useDesk();
  const failed = useFailure(task);
  const root = useRef<HTMLDivElement>(null);

  // ---- What there is ----

  const { entries, listError, activity, ready } = useDatabaseActivity(db, project?.id ?? null, beside ? task : null, activityRevision);
  useEffect(() => {
    const changed = () => setRevision((v) => v + 1);
    window.addEventListener("duolo:connections-changed", changed);
    return () => window.removeEventListener("duolo:connections-changed", changed);
  }, []);
  const targets = useRef(new Map<string, string>());
  useEffect(() => {
    let live = true;
    Promise.all([db.library(), db.drivers()]).then(
      ([all, kinds]) => {
        if (!live) return;
        const before = targets.current;
        targets.current = new Map(all.map((c) => [c.id, JSON.stringify(c.target)]));
        const moved = (id: string) => before.has(id) && before.get(id) !== targets.current.get(id);
        setLoadError("");
        setDrivers(kinds);
        setLibrary(all.map(stamped));
        // What was read from a connection that is gone or leads elsewhere now goes with it; SQL written for it stays.
        setState((s) => {
          const lost = s.docs.filter((d) => d.connection !== null && (!targets.current.has(d.connection) || (moved(d.connection) && (d.kind === "table" || d.kind === "preview"))));
          const left = lost.reduce((open, d) => close(open, d.id), s);
          return { ...left, docs: left.docs.map((d) => (d.kind === "sql" && d.report && moved(d.connection) ? { ...d, report: undefined } : d)) };
        });
      },
      (e) => live && setLoadError(errorMessage(t, e)),
    );
    return () => {
      live = false;
    };
  }, [db, revision, t]);
  const changed = announce;

  /** Projects a connection can be linked to: Duolo keeps no grants for one on another host. */
  const local = useMemo(() => projects.filter((p) => !p.host), [projects]);
  const here = project && !project.host ? project.id : null;
  const connections = library ?? [];
  const linked = useMemo(() => (library ?? []).filter((c) => here !== null && c.projects.includes(here)).map((c) => c.id), [library, here]);
  const connection = connections.find((c) => c.id === state.connection) ?? connections.find((c) => linked.includes(c.id)) ?? connections[0] ?? null;
  const catalogs = useRef(new Map<string, { key: string; catalog: Catalog }>());
  const catalogOf = (c: DatabaseConnection): Catalog | null => {
    const driver = drivers.find((d) => d.kind === c.target.kind);
    if (!driver) return null;
    const key = version(c);
    const known = catalogs.current.get(c.id);
    if (known?.key === key) return known.catalog;
    const catalog = new Catalog(db, c, driver);
    catalogs.current.set(c.id, { key, catalog });
    return catalog;
  };
  const catalog = connection && catalogOf(connection);
  const { saved, save } = useSaved(ctx, connection?.id ?? "", onError);

  // ---- What is open ----

  const open = (doc: Doc) => {
    setDrawer(false);
    setState((s) => show(s, doc));
  };
  const openTable = (id: string, table: TableName, filters: Filter[] = [], keepIt = false) => {
    const doc = tableDoc(id, table, filters, !keepIt);
    setDrawer(false);
    setState((s) => {
      // The table is there already, with filters of its own: shown as it was left.
      const there = !filters.length && s.docs.find((d) => d.kind === "table" && d.connection === id && d.schema === table.schema && d.table === table.table);
      const next = show(s, there || doc);
      return keepIt ? change(next, next.active!, { passing: false }) : next;
    });
  };
  const newSql = (id: string, sql = "") => {
    setDrawer(false);
    setState((s) => {
      const number = s.numbers + 1;
      return show({ ...s, numbers: number }, { id: `sql:${number}`, kind: "sql", connection: id, sql, number });
    });
  };
  /** Shows the conversation's results, at one of them. */
  const analysis = (id?: string) => {
    if (task === null) return;
    setDrawer(false);
    setState((s) => ({ ...addBlocks(s, task, [], id), active: analysisId(task) }));
    if (!id) return;
    flash(id);
    // It may still have to be fetched and drawn.
    const show = (left: number) => {
      const block = root.current?.querySelector(`[data-db-block="${CSS.escape(id)}"]`);
      if (block) block.scrollIntoView({ block: "nearest" });
      else if (left) setTimeout(() => show(left - 1), 60);
    };
    requestAnimationFrame(() => show(20));
  };
  const keepResult = (c: DatabaseConnection) =>
    task === null ? undefined : (report: Report) => {
      const id = `mine:${report.id}`;
      setState((s) => addBlocks(s, task, [{ id, connection: c.id, version: version(c), title: titleOf(report.sql), at: Date.now(), mine: true, report }]));
      analysis(id);
    };
  const pick = (id: string) => setState((s) => ({ ...s, connection: id, active: s.docs.some((d) => d.id === s.active && d.connection === id) ? s.active : null }));
  const leave = (doc: Doc) => {
    if (doc.kind === "table" && countEdits(doc.edits)) return setClosing(doc.id);
    setState((s) => close(s, doc.id));
  };
  const active = state.docs.find((d) => d.id === state.active) ?? null;

  const { pending, records, proposals = [] } = activity;
  const results = records.filter((item) => item.available && item.record.success && item.record.action === "query");
  const latest = results[0];
  const inAnalysis = beside && !folded && task !== null && state.active === analysisId(task);
  const newest = latest ? (latest.record.at ?? latest.record.time * 1000) : 0;
  useEffect(() => {
    if (inAnalysis && newest) setSeen((s) => ({ ...s, [task]: newest }));
  }, [inAnalysis, newest, task]);
  const unseen = results.filter((r) => (r.record.at ?? r.record.time * 1000) > (seen[task ?? -1] ?? 0));
  /** The query a suggestion is for: the one it names, or the one opened for it. */
  const isFor = (p: DatabaseProposal, doc: Doc) =>
    doc.kind === "sql" && p.connection === doc.connection && (p.id === doc.offer || (p.query === doc.number && !proposals.some((x) => x.id === doc.offer)));
  const offerFor = (doc: Doc) => proposals.find((p) => isFor(p, doc));
  const showOffer = (id: string) => {
    const offer = proposals.find((p) => p.id === id);
    if (!offer) return;
    setDrawer(false);
    setState((s) => {
      const doc = s.docs.find((d) => isFor(offer, d));
      if (doc) return show(s, doc);
      const number = s.numbers + 1;
      return show({ ...s, numbers: number }, { id: `sql:${number}`, kind: "sql", connection: offer.connection, sql: "", number, offer: id });
    });
  };
  const settle = (id: string) => {
    if (task !== null) void db.settle(task, id).then(announce, onError);
  };
  const preview = () => {
    if (task === null || !pending?.connection || !pending.operation?.sql) return;
    open({ id: `preview:${pending.id}`, kind: "preview", connection: pending.connection, task, request: pending.id, sql: pending.operation.sql });
  };
  // What the user pointed at in the chat.
  const { wanted } = desk;
  useEffect(() => {
    if (!wanted || !beside || folded || wanted.task !== task || !ready || !library || !drivers.length) return;
    tell({ wanted: null });
    if (wanted.place.kind === "result") analysis(wanted.place.id);
    else if (wanted.place.kind === "offer") showOffer(wanted.place.id);
    else preview();
  });
  useEffect(() => {
    tell({ beside: beside && !folded ? task : null });
    return () => tell({ beside: null });
  }, [beside, folded, task]);
  // Asked for from a task: to what its agent needs answered, or read last. From a project: to a connection of its own.
  const answered = useRef(0);
  useEffect(() => {
    if (!library || !drivers.length || answered.current === opened) return;
    if (beside) {
      if (!ready) return;
      answered.current = opened;
      if (wanted) return;
      if (pending?.connection) pick(pending.connection);
      else if (!pending && latest) analysis();
      else if (linked.length && !linked.includes(connection?.id ?? "")) pick(linked[0]);
      return;
    }
    answered.current = opened;
    if (!library.length || (here !== null && !linked.length)) open({ id: "add", kind: "add", connection: null });
    else if (here !== null && !linked.includes(state.connection)) pick(linked[0]);
  });

  // ---- To an agent ----

  const inView = beside && task !== null ? task : null;
  /** Lets the user choose a task when none that may use the connection is in view. */
  const refer = (c: DatabaseConnection, ref: Reference, at: HTMLElement) => {
    if (inView !== null && here !== null && c.projects?.includes(here)) return onReference(inView, ref);
    const box = at.getBoundingClientRect();
    const tasks = local.filter((p) => c.projects?.includes(p.id)).flatMap((p) => p.tasks.map((x) => ({ x, p })));
    setMenu({
      x: box.left,
      y: box.bottom + 4,
      entries: tasks.slice(0, 20).map(({ x, p }) => ({ label: `${x.untitled ? t("task.untitled") : x.title} · ${p.name}`, run: () => onReference(x.id, ref) })),
    });
  };
  const [chips, setChips] = useState<Reference[]>([]);
  const [askFocus, setAskFocus] = useState(0);
  /** To the chat beside, or into the question asked from here. */
  const hand = (c: DatabaseConnection, ref: Reference, at: HTMLElement) => {
    if (beside) return refer(c, ref, at);
    setChips((refs) => [...refs.filter((r) => r.id !== ref.id), ref]);
    setAskFocus((n) => n + 1);
  };
  /** Whether some agent could take a reference to it. Beside a task: one of a project it is linked to. */
  const referable = (c: DatabaseConnection) => !beside || local.some((p) => c.projects?.includes(p.id) && p.tasks.length > 0);
  const referReport = (c: DatabaseConnection) => (referable(c) ? (report: Report, at: HTMLElement) => hand(c, resultRef(t, c, report), at) : undefined);
  const fix = (c: DatabaseConnection) =>
    referable(c)
      ? (sql: string, message: string, at: HTMLElement) =>
          hand(c, {
            id: JSON.stringify([c.id, "error", sql]),
            source: SOURCE,
            version: version(c),
            kind: "error",
            presentation: "code",
            alias: "sql:" + c.name,
            label: c.name + " · SQL",
            data: { connection: c.id, sql: clip(sql, 2048), error: clip(message, 1000), truncated: sql.length > 2048 || message.length > 1000 },
          }, at)
      : undefined;

  /** The request was answered: what it returned, if anything, goes on the analysis page. A write says what it did. */
  const answeredWith = (asked: NonNullable<DatabaseActivity["pending"]>, c?: DatabaseConnection) => (result: DatabaseResult | null) => {
    if (!result || task === null) return;
    const sql = asked.operation?.sql ?? "";
    const wrote = asked.operation?.action === "execute";
    if (wrote && !result.columns.length) return setWrote(t("db.affected", { count: result.affected ?? 0 }));
    if (wrote && c)
      setState((s) => addBlocks(s, task, [{ id: asked.id, connection: c.id, version: version(c), title: titleOf(sql), at: Date.now(), report: { id: asked.id, time: Date.now() / 1000, sql, result, reusable: false } }]));
    analysis(asked.id);
  };
  const access = connection && entries.find(([c]) => c.id === connection.id);
  const grant = async (level: DatabaseAccess) => {
    setLevels(false);
    if (!project || task === null || !connection) return;
    try {
      if (!access) await db.link(project.id, connection.id);
      const answers = level && pending && !pending.connection ? pending.id : undefined;
      await db.grant(project.id, task, connection.id, level, answers);
      if (answers && agentOfTask) void db.askAgent(task, agentOfTask.agent, t("db.goOn")).catch(() => {});
      changed();
    } catch (e) {
      onError(e);
    }
  };
  const agentOfTask = useMemo(() => {
    const writer = project?.tasks.find((x) => x.id === inView)?.agents.find((a) => a.role === "writer");
    return writer && inView !== null ? { task: inView, agent: writer.id } : null;
  }, [project, inView]);

  // ---- Asking from here ----

  /** The task last seen beside the page: covered, the conversation goes on with it. */
  const [shared, setShared] = useState<number | null>(null);
  useEffect(() => {
    if (beside) setShared(task);
  }, [beside, task]);
  const askTargets = useMemo<AskTarget[]>(() => {
    const name = (id: number) => projects.flatMap((p) => p.tasks).find((x) => x.id === id);
    const own = task !== null && here !== null ? name(task) : undefined;
    const list: AskTarget[] = [{ key: "new", label: t("db.newChat"), hint: t("db.newChatHint"), to: { project: null } }];
    const near = local.filter((p) => p.id === here || (connection?.projects ?? []).includes(p.id)).sort((a, b) => Number(b.id === here) - Number(a.id === here));
    list.push(...near.slice(0, 6).map((p) => ({ key: `project:${p.id}`, label: t("db.newChatIn", { project: p.name }), to: { project: p.id } })));
    if (own) list.push({ key: `task:${own.id}`, label: t("db.continueChat", { task: own.id }), hint: own.untitled ? undefined : own.title, to: { task: own.id } });
    return list;
  }, [projects, local, here, task, connection, t]);
  const [chosen, setChosen] = useState<string | null>(null);
  const target = askTargets.find((x) => x.key === (chosen ?? (shared !== null && shared === task ? `task:${shared}` : "new"))) ?? askTargets[0];
  const goesOn = "task" in target.to ? target.to.task : null;
  /** What that task may do already. */
  const [had, setHad] = useState<{ task: number; list: [DatabaseConnection, DatabaseAccess][] } | null>(null);
  useEffect(() => {
    if (beside || goesOn === null || here === null) return;
    let live = true;
    db.list(here, goesOn).then((list) => live && setHad({ task: goesOn, list }), () => {});
    return () => {
      live = false;
    };
  }, [db, beside, goesOn, here, revision]);
  const levelOf = (c: DatabaseConnection): DatabaseAccess => (had && had.task === goesOn ? (had.list.find(([x]) => x.id === c.id)?.[1] ?? null) : null);
  const [picked, setPicked] = useState<{ key: string; level: DatabaseAccess } | null>(null);
  const pickedKey = `${connection?.id}/${target.key}`;
  const askLevel = picked?.key === pickedKey ? picked.level : ((connection && levelOf(connection)) ?? "read");
  /** The document left out of the question. */
  const [leftOut, setLeftOut] = useState<string | null>(null);
  const seenDoc = (): Reference | null => {
    if (!connection || !active || active.id === leftOut || active.connection !== connection.id) return null;
    const ref = active.kind === "table" ? connectionRef(connection, active) : active.kind === "sql" && active.sql.trim() ? queryRef(connection, `${t("db.tabQuery")} ${active.number}`, active.number, active.sql) : null;
    return ref && !chips.some((r) => r.id === ref.id) ? ref : null;
  };
  const auto = seenDoc();
  const ask = async (text: string) => {
    if (!connection) return false;
    const refs = [...(auto ? [auto] : []), ...chips];
    if (!refs.some((r) => r.data.connection === connection.id)) refs.unshift(connectionRef(connection));
    // Sending lets this conversation use what is asked about, as the question shows, and nothing else.
    const used = connections.filter((c) => refs.some((r) => r.data.connection === c.id));
    const message: PageAsk = {
      text,
      refs,
      to: target.to,
      prepare: async (inProject, id) => {
        // A task that goes on keeps what it may do, unless another level was picked here. Asked now: what the
        // question showed may not have been loaded yet.
        const now = new Map(goesOn === null ? [] : (await db.list(inProject, id)).map(([c, access]) => [c.id, access]));
        for (const c of used) {
          const chose = c.id === connection.id && picked?.key === pickedKey ? picked.level : null;
          const level = chose ?? now.get(c.id) ?? "read";
          if (!c.projects.includes(inProject)) await db.link(inProject, c.id);
          if (goesOn === null || now.get(c.id) !== level) await db.grant(inProject, id, c.id, level);
        }
        changed();
      },
    };
    if (!(await onAsk(message))) return false;
    setChips([]);
    setChosen(null);
    setPicked(null);
    setLeftOut(null);
    return true;
  };

  // ---- Room and keys ----

  useEffect(() => {
    if (!root.current) return;
    // Folded away it keeps the shape it comes back in.
    const watch = new ResizeObserver(([entry]) => entry.contentRect.width > 60 && setNarrow(entry.contentRect.width < NARROW));
    watch.observe(root.current);
    return () => watch.disconnect();
  }, []);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const mine = e.target === document.body || root.current?.contains(e.target as Node);
      if (!mine || composing(e) || e.defaultPrevented || folded) return;
      if (matches(e, "⌘P")) setQuick((on) => !on);
      else if (!matches(e, "⌘L")) return;
      else if (beside) onFocusTask();
      else setAskFocus((n) => n + 1);
      e.preventDefault();
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [beside, folded, onFocusTask]);
  useEffect(() => {
    root.current?.querySelector('.db-tabbar [aria-selected="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [state.active, narrow]);
  const treeOpen = narrow ? drawer : state.tree;
  const toggleTree = () => (narrow ? setDrawer(!drawer) : setState((s) => ({ ...s, tree: !s.tree })));

  const titleFor = (doc: Doc) => {
    switch (doc.kind) {
      case "table": return doc.table;
      case "sql": return `${t("db.tabQuery")} ${doc.number}`;
      case "analysis": return `${t("db.analysis")} · #${doc.task}`;
      case "preview": return `${t("db.previewWrite")} · #${doc.task}`;
      case "settings": return connections.find((c) => c.id === doc.connection)?.name ?? "";
      case "history": return t("db.history");
      case "add": return t("db.add");
    }
  };
  const driverName = connection && (drivers.find((d) => d.kind === connection.target.kind)?.name ?? connection.target.kind);
  const level = access?.[1] ?? null;
  const levelName = t(LEVELS.find(([v]) => v === level)![1]);
  const taskTitle = project?.tasks.find((x) => x.id === task);
  const settings = () => connection && open({ id: `settings:${connection.id}`, kind: "settings", connection: connection.id });
  const history = () => connection && open({ id: `history:${connection.id}`, kind: "history", connection: connection.id });
  const add = () => open({ id: "add", kind: "add", connection: null });
  const loaded = library !== null && drivers.length > 0;

  const view = (doc: Doc) => {
    const on = doc.id === state.active;
    const c = connections.find((x) => x.id === doc.connection);
    const cat = c && catalogOf(c);
    if (doc.kind === "add")
      return on && (
        <div key={doc.id} className="db-page"><div>
          <Connect
            key={here ?? ""}
            drivers={drivers}
            project={project && !project.host ? project : null}
            projects={local}
            editing={null}
            linkable={here !== null ? connections.filter((x) => !x.projects.includes(here)) : []}
            onCancel={connections.length ? () => setState((s) => close(s, doc.id)) : null}
            onSaved={(id) => {
              setState((s) => ({ ...close(s, doc.id), connection: id, active: null }));
              changed();
            }}
            onRemoved={changed}
            onChanged={changed}
          />
        </div></div>
      );
    if (doc.kind === "analysis")
      return on && (
        <AnalysisView key={doc.id} doc={doc} project={project?.id ?? null} records={doc.task === task ? results : []} connections={connections} versions={new Map(connections.map((x) => [x.id, version(x)]))}
          asking={beside && doc.task === task} exportCsv={exportCsv} onQuery={(id, sql) => newSql(id, sql)}
          onAdd={(blocks: Block[]) => setState((s) => addBlocks(s, doc.task, blocks))}
          onChange={(update) => setState((s) => changeBlocks(s, doc.task, update))}
          onReference={(id) => { const of = connections.find((x) => x.id === id); return of && referReport(of); }} />
      );
    if (!c || !cat) return null;
    switch (doc.kind) {
      case "table":
        return (
          <TableView key={doc.id} doc={doc} update={(patch) => setState((s) => change(s, doc.id, patch))} connection={c} catalog={cat} active={on} tools={tools}
            onOpenTable={(table, filters) => openTable(c.id, table, filters)} onReference={referReport(c)} exportCsv={exportCsv} />
        );
      case "sql":
        return (
          <SqlView key={doc.id} doc={doc} connection={c} connections={connections} catalog={cat} active={on}
            update={(patch) => {
              // The library can change targets in the same batch as a query or page returns, before the editor renders.
              if (patch.report && targets.current.get(c.id) !== JSON.stringify(c.target)) return;
              setState((s) => change(s, doc.id, patch));
            }}
            saved={saved} onSave={save} onConnection={(id) => setState((s) => ({ ...change(s, doc.id, { connection: id, report: undefined }), connection: id }))}
            onReference={referReport(c)} onFix={fix(c)} onKeep={keepResult(c)}
            onAsk={referable(c) ? (sql, at) => hand(c, queryRef(c, titleFor(doc), doc.number, sql), at) : undefined} offer={offerFor(doc)} onSettle={settle} exportCsv={exportCsv} />
        );
      case "preview":
        return on && <PreviewView key={doc.id} doc={doc} connection={c} waiting={beside && ready ? pending?.id === doc.request : null} />;
      case "settings":
        return on && (
          <Settings key={doc.id} connection={c} drivers={drivers} projects={local} project={here} task={inView} revision={revision} onChanged={changed}
            onRemoved={() => {
              setState((s) => close(s, doc.id));
              changed();
            }} />
        );
      case "history":
        return on && (
          <HistoryView key={doc.id} doc={doc} records={task === null ? [] : results} revision={activityRevision} onReport={(item) => analysis(item.record.id)} onPick={(sql) => newSql(c.id, sql)} />
        );
    }
  };
  const dirty = closing && state.docs.find((d) => d.id === closing);
  const fresh = beside && !inAnalysis && unseen.length ? unseen[0] : null;
  const freshName = connections.find((c) => c.id === fresh?.connection)?.name;
  const offered = beside && proposals.find((p) => connections.some((c) => c.id === p.connection) && !(active && offerFor(active)?.id === p.id));
  // The chat beside shows it, with the answers there are.
  const asksHere = beside && project && task !== null && pending && !desk.chats.includes(task);
  const hero = !beside && !active && loaded;
  const askBar = !beside && !folded && loaded && connection && (
    <AskBar key="ask" connection={connection} level={askLevel} onLevel={(level) => setPicked({ key: pickedKey, level })} auto={auto} onAuto={() => active && setLeftOut(active.id)}
      refs={chips} onRefs={setChips} targets={askTargets} target={target} onTarget={setChosen} focus={askFocus} hero={hero} onSend={ask} />
  );
  return (
    <Db.Provider value={db}>
      <AgentOfTask.Provider value={agentOfTask}>
        <div className={`db-workspace${narrow ? " is-narrow" : ""}${folded ? " is-folded" : ""}`} ref={root}>
          {folded && (
            <Rail waiting={!!pending || !!offered} onClose={onClose}
              tabs={[
                ...(task !== null && unseen.length > 0 && !state.docs.some((d) => d.id === analysisId(task)) ? [{ id: analysisId(task), label: `${t("db.analysis")} · #${task}`, icon: <ChartColumn size={16} strokeWidth={1.75} />, on: false, count: unseen.length }] : []),
                ...state.docs.map((doc) => {
                  const Icon = ICONS[doc.kind];
                  return { id: doc.id, label: titleFor(doc), icon: <Icon size={16} strokeWidth={1.75} />, on: doc.id === state.active, count: doc.id === analysisId(task ?? -1) ? unseen.length : 0 };
                }),
              ]}
              onOpen={(id) => {
                onFold(false);
                if (id && id === analysisId(task ?? -1)) analysis();
                else if (id) setState((s) => ({ ...s, active: id, connection: s.docs.find((d) => d.id === id)?.connection ?? s.connection }));
              }} />
          )}
          <div className="db-panes" hidden={folded}>
          {treeOpen && narrow && <div className="db-shade" onMouseDown={() => setDrawer(false)} />}
          {treeOpen && (
            <Tree
              connections={connections}
              linked={linked}
              connection={connection}
              catalog={catalog}
              saved={saved}
              current={active?.kind === "table" && active.connection === connection?.id ? active : null}
              onConnection={pick}
              onAdd={add}
              onTable={(table, keepIt) => connection && openTable(connection.id, table, [], keepIt)}
              onSql={(sql) => connection && newSql(connection.id, sql)}
              onNew={() => connection && newSql(connection.id)}
              onHistory={history}
              onSettings={settings}
              onAsk={connection && referable(connection) ? (table, at) => hand(connection, connectionRef(connection, table), at) : undefined}
            />
          )}
          <div className="db-work">
            <header className={`db-top${treeOpen && !narrow ? "" : " page-top"}`} data-tauri-drag-region>
              <button className={`icon-btn${treeOpen ? " strong" : ""}`} title={t("db.showTables")} aria-label={t("db.showTables")} aria-expanded={treeOpen} onClick={toggleTree}>
                <PanelLeft size={15} strokeWidth={1.75} />
              </button>
              <button className="db-address" title={connection ? targetAddress(connection.target) : undefined} onClick={() => setQuick(true)}>
                {connection ? <Dot ok={connection.ok} /> : <Database size={13} />}
                <span className="ellipsis">
                  {connection?.name ?? t("db.title")}
                  {active && active.kind !== "settings" && <><span className="dim"> / </span>{titleFor(active)}</>}
                </span>
                <span className="grow" />
                <small className="ellipsis">{driverName}</small>
                <kbd>{kbd("⌘P")}</kbd>
              </button>
              {beside && connection && here !== null && (
                <span className="db-anchor is-end">
                  <button className={`db-pill${level === "write" ? " is-write" : ""}`} title={`${t("db.tabAccess")} · #${task}`} aria-haspopup="menu" aria-expanded={levels} onClick={() => setLevels(!levels)}>
                    <span className="ellipsis">{access ? levelName : t("db.notLinked")}</span>
                    <ChevronDown size={11} />
                  </button>
                  {levels && (
                    <Popover onClose={() => setLevels(false)}>
                      <div className="menu-title">{t("db.tabAccess")} · #{task}</div>
                      {LEVELS.map(([value, name, hint]) => (
                        <button key={name} className={`menu-item db-level${access && value === level ? " is-on" : ""}`} role="menuitemradio" aria-checked={!!access && value === level} onClick={() => void grant(value)}>
                          <span>{t(name)}<small>{t(hint)}</small></span>
                        </button>
                      ))}
                      <div className="menu-sep" />
                      <button className="menu-item" onClick={() => { setLevels(false); settings(); }}>{t("db.settings")}</button>
                    </Popover>
                  )}
                </span>
              )}
              {task !== null && !beside && <button className="icon-btn" title={`${t("db.fold")} ${kbd("⌘⌥B")}`} aria-label={t("db.fold")} onClick={() => { onExpand(false); onFold(true); }}><PanelRightClose size={15} strokeWidth={1.75} /></button>}
              {task !== null && (beside ? (
                <button className="icon-btn" title={t("db.expand")} aria-label={t("db.expand")} onClick={() => onExpand(true)}><Maximize2 size={14} strokeWidth={1.75} /></button>
              ) : (
                <button className="icon-btn" title={t("db.beside", { task: taskTitle && !taskTitle.untitled ? taskTitle.title : `#${task}` })} aria-label={t("db.beside", { task: `#${task}` })} onClick={() => onExpand(false)}><Columns2 size={14} strokeWidth={1.75} /></button>
              ))}
              {beside ? (
                <button className="icon-btn" title={`${t("db.fold")} ${kbd("⌘⌥B")}`} aria-label={t("db.fold")} onClick={() => onFold(true)}><PanelRightClose size={15} strokeWidth={1.75} /></button>
              ) : (
                <button className="icon-btn" title={t("common.collapse")} aria-label={t("common.collapse")} onClick={onClose}><X size={15} strokeWidth={1.75} /></button>
              )}
            </header>
            {state.docs.length > 0 && (
              <div className="db-tabbar">
                <div className="sp-tabs" role="tablist">
                  {state.docs.map((doc) => {
                    const Icon = ICONS[doc.kind];
                    const on = doc.id === state.active;
                    const edited = doc.kind === "table" && countEdits(doc.edits) > 0;
                    return (
                      <div key={doc.id} role="tab" tabIndex={0} aria-selected={on} title={titleFor(doc)} className={`sp-tab${on ? " is-on" : ""}${doc.kind === "table" && doc.passing ? " is-passing" : ""}`}
                        onClick={() => setState((s) => show(s, doc))}
                        onDoubleClick={() => doc.kind === "table" && setState((s) => change(s, doc.id, { passing: false }))}
                        onAuxClick={(e) => e.button === 1 && leave(doc)}
                        onKeyDown={(e) => e.target === e.currentTarget && (e.key === "Enter" || e.key === " ") && setState((s) => show(s, doc))}
                      >
                        <span className="sp-tab-ico"><Icon size={13} strokeWidth={1.75} /></span>
                        <span className="ellipsis">{titleFor(doc)}</span>
                        {edited && <span className="db-edited" />}
                        <button className="sp-tab-close" title={t("common.collapse")} aria-label={t("common.collapse")} onClick={(e) => { e.stopPropagation(); leave(doc); }}><X size={11} /></button>
                      </div>
                    );
                  })}
                </div>
                {connection && <button className="icon-btn" title={t("db.newQuery")} aria-label={t("db.newQuery")} onClick={() => newSql(connection.id)}><Plus size={14} strokeWidth={1.75} /></button>}
                <span className="grow" />
                <span className="db-tools" ref={setTools} />
              </div>
            )}
            {asksHere && (
              <ApprovalCard key={pending.id} db={db} project={project.id} task={task} agent={agentOfTask?.agent ?? null} pending={pending} entries={entries} connection={connection?.id} onPreview={preview} onDone={answeredWith(pending, connections.find((c) => c.id === pending.connection))} />
            )}
            {beside && failed && !desk.chats.includes(failed.task) && failed.request !== pending?.id && <FailureNote failed={failed} />}
            {wrote && (
              <div className="db-message" role="status">
                <Check size={13} strokeWidth={1.75} />
                <span className="grow">{wrote}</span>
                <button className="icon-btn" title={t("voice.dismiss")} aria-label={t("voice.dismiss")} onClick={() => setWrote("")}><X size={12} /></button>
              </div>
            )}
            {offered && (
              <button className="db-latest" onClick={() => showOffer(offered.id)}>
                <SquarePen size={13} strokeWidth={1.75} />
                <span className="ellipsis">{t(offered.query ? "db.offer" : "db.offerNew")}{offered.note && ` · ${offered.note}`}</span>
              </button>
            )}
            {fresh && !pending && (
              <button className="db-latest" onClick={() => analysis(fresh.record.id)}>
                <ChartColumn size={13} strokeWidth={1.75} />
                <span className="ellipsis">{t("db.agentRead", { name: freshName ?? "" })} · {titleOf(fresh.record.sql, fresh.record.title)}</span>
              </button>
            )}
            {dirty && dirty.kind === "table" && (
              <div className="db-message" role="alert">
                <span className="grow">{t("db.closeUnsaved", { table: dirty.table, count: countEdits(dirty.edits) })}</span>
                <button className="btn small" onClick={() => setClosing(null)}>{t("common.cancel")}</button>
                <button className="btn small primary danger" onClick={() => { setClosing(null); setState((s) => close(s, dirty.id)); }}>{t("db.discard")}</button>
              </div>
            )}
            {(loadError || listError) && (
              <p role="alert" className="db-error db-strip">
                <span className="grow">{loadError || listError}</span>
                <button className="btn small" onClick={changed}>{t("setup.retry")}</button>
              </p>
            )}
            {error && (
              <p role="alert" className="db-error db-strip">
                <span className="grow">{error}</span>
                <button className="icon-btn" title={t("common.collapse")} aria-label={t("common.collapse")} onClick={() => setError("")}><X size={12} /></button>
              </p>
            )}
            {loaded && state.docs.map(view)}
            {!loaded && !loadError && <div className="db-empty">{t("common.pleaseWait")}</div>}
            {hero && connection && askBar}
            {loaded && !active && !(hero && connection) && (
              <div className="db-empty db-start">
                <Database size={26} strokeWidth={1.25} />
                <span>{t(connection ? "db.startHint" : "db.startEmpty")}</span>
                <span className="db-actions">
                  {connection ? (
                    <>
                      <button className="btn" onClick={() => setQuick(true)}>{t("db.quickOpen")} <kbd>{kbd("⌘P")}</kbd></button>
                      <button className="btn" onClick={() => newSql(connection.id)}>{t("db.newQuery")}</button>
                    </>
                  ) : (
                    <button className="btn primary" onClick={add}>{t("db.add")}</button>
                  )}
                </span>
              </div>
            )}
          </div>
          </div>
          {!hero && askBar}
          {quick && (
            <QuickOpen connections={connections} connection={connection} catalog={catalog} saved={saved} onClose={() => setQuick(false)}
              onTable={(table) => connection && openTable(connection.id, table)} onSql={(sql) => connection && newSql(connection.id, sql)}
              onNew={() => connection && newSql(connection.id)} onHistory={history} onConnection={pick} onAdd={add} />
          )}
          {menu && <ContextMenu at={menu} entries={menu.entries} onDismiss={() => setMenu(null)} />}
        </div>
      </AgentOfTask.Provider>
    </Db.Provider>
  );
}

/** A connection's own page: who may use it, and how it is reached. */
function Settings({ connection: c, drivers, projects, project, task, revision, onChanged, onRemoved }: {
  connection: DatabaseLibraryEntry;
  drivers: DatabaseDriver[];
  projects: PluginPageProps["projects"];
  project: string | null;
  task: number | null;
  revision: number;
  onChanged(): void;
  onRemoved(): void;
}) {
  const t = useT();
  const [editing, setEditing] = useState(false);
  return (
    <div className="db-page"><div>
      <div>
        <h2>{c.name}</h2>
        <small className="db-hint selectable">{targetAddress(c.target)}</small>
      </div>
      <span className="db-seg" role="group">
        <button aria-pressed={!editing} onClick={() => setEditing(false)}>{t("db.tabAccess")}</button>
        <button aria-pressed={editing} onClick={() => setEditing(true)}>{t("db.connection")}</button>
      </span>
      {editing ? (
        <Connect key={version(c)} drivers={drivers} project={null} projects={projects} editing={c} linkable={[]} onCancel={null} onSaved={onChanged} onRemoved={onRemoved} onChanged={onChanged} />
      ) : (
        <AccessPane key={`${project}`} connection={c} projects={projects} project={project} task={task} revision={revision} onChanged={onChanged} />
      )}
    </div></div>
  );
}

/** What ran on a connection since Duolo started, by whom. A statement opens as a query; what the task's agent read, as
 *  its rows. */
function HistoryView({ doc, records, revision, onReport, onPick }: { doc: HistoryDoc; records: Activity[]; revision: number; onReport(item: Activity): void; onPick(sql: string): void }) {
  const db = useDatabase();
  const { t, locale } = useI18n();
  const [history, setHistory] = useState<DatabaseRecord[] | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    db.history(doc.connection).then(
      (list) => live && setHistory(list),
      (e) => live && setError(errorMessage(t, e)),
    );
    return () => {
      live = false;
    };
  }, [db, doc.connection, revision, t]);
  if (error || !history?.length) return <div className="db-empty">{error || t(history ? "db.noHistory" : "common.pleaseWait")}</div>;
  return (
    <div className="db-records">
      {history.map((h, i) => {
        const read = records.find((r) => r.record.id === h.id && r.available);
        return (
          <button key={h.id ?? i} className="db-record" disabled={!read && (!h.sql || !h.complete || h.parameterized)} title={h.sql} onClick={() => (read ? onReport(read) : onPick(h.sql))}>
            <span className={`db-dot ${h.success ? "is-ok" : "is-bad"}`} />
            <code className="ellipsis grow">{h.sql.replace(/\s+/g, " ") || t("db.tabSchema")}</code>
            {!h.complete && <small>{t("db.limited")}</small>}
            {h.parameterized && <small>{t("db.parametersOmitted")}</small>}
            <small>{h.task ? `#${h.task}` : t("db.fromYou")}</small>
            <small>{ago(h.time, locale)}</small>
          </button>
        );
      })}
    </div>
  );
}
