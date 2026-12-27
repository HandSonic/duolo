import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, Columns2, Database, History, Maximize2, PanelLeft, Plus, ScanText, Settings2, SquareTerminal, Table2, X } from "lucide-react";
import { errorMessage, useI18n, useT } from "../../i18n";
import { composing, kbd, matches } from "../../lib/platform";
import { ContextMenu, Popover, type MenuEntry, type PluginPageProps, type Reference } from "../../ui";
import "./database.css";
import { AccessPane, ago, LEVELS } from "./Access";
import { databaseApi, targetAddress, type DatabaseAccess, type DatabaseConnection, type DatabaseDriver, type DatabaseLibraryEntry, type DatabaseRecord } from "./api";
import { ApprovalCard } from "./ApprovalCard";
import { clip, connectionRef, resultRef, SOURCE, stamped, time, version, type Report } from "./analysis";
import { Catalog } from "./catalog";
import { AgentOfTask } from "./ClientLibrary";
import { Connect } from "./Connect";
import { Db, useDatabase } from "./context";
import { change, close, keep, kept, show, tableDoc, type Doc, type HistoryDoc, type Open, type ReportDoc } from "./docs";
import { QuickOpen } from "./QuickOpen";
import { ResultView } from "./ResultView";
import { countEdits, type Filter, type TableName } from "./sql";
import { SqlView } from "./SqlView";
import { TableView } from "./TableView";
import { Dot, Tree } from "./Tree";
import { readReport, useDatabaseActivity, type Activity } from "./useDatabaseActivity";

/** Narrower than this the tables open over the work instead of beside it. */
const NARROW = 800;
const ICONS = { table: Table2, sql: SquareTerminal, report: ScanText, settings: Settings2, history: History, add: Plus } as const;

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
 *  main area, or stands beside a task: then it also shows what the task may do and what its agent asks for. */
export function Workspace(props: PluginPageProps) {
  const { ctx, project, projects, task, beside, activityRevision, opened, exportCsv, onReference, onExpand, onClose } = props;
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
  const [quick, setQuick] = useState(false);
  const [levels, setLevels] = useState(false);
  const [drawer, setDrawer] = useState(false);
  const [narrow, setNarrow] = useState(false);
  const [closing, setClosing] = useState<string | null>(null);
  const [resolving, setResolving] = useState(false);
  const [menu, setMenu] = useState<{ x: number; y: number; entries: MenuEntry[] } | null>(null);
  const [tools, setTools] = useState<HTMLElement | null>(null);
  const [seen, setSeen] = useState<string[]>([]);
  const root = useRef<HTMLDivElement>(null);

  // ---- What there is ----

  const { entries, listError, activity, ready, refresh } = useDatabaseActivity(db, project?.id ?? null, beside ? task : null, activityRevision);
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
          const lost = s.docs.filter((d) => d.connection !== null && (!targets.current.has(d.connection) || (moved(d.connection) && (d.kind === "table" || d.kind === "report"))));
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
  const changed = useCallback(() => window.dispatchEvent(new CustomEvent("duolo:connections-changed")), []);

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
  const openReport = (item: Activity, report?: Report) => {
    if (task === null) return;
    setSeen((ids) => [...ids, item.record.id]);
    open({ id: `report:${item.record.id}`, kind: "report", connection: item.connection, task, record: item.record.id, time: item.record.time, report });
  };
  const pick = (id: string) => setState((s) => ({ ...s, connection: id, active: s.docs.some((d) => d.id === s.active && d.connection === id) ? s.active : null }));
  const leave = (doc: Doc) => {
    if (doc.kind === "table" && countEdits(doc.edits)) return setClosing(doc.id);
    setState((s) => close(s, doc.id));
  };
  const active = state.docs.find((d) => d.id === state.active) ?? null;

  const { pending, records } = activity;
  const latest = records.find((item) => item.available);
  // Asked for from a task: to what its agent needs answered, or read last. From a project: to a connection of its own.
  const answered = useRef(0);
  useEffect(() => {
    if (!library || !drivers.length || answered.current === opened) return;
    if (beside) {
      if (!ready) return;
      answered.current = opened;
      if (pending?.connection) pick(pending.connection);
      else if (!pending && latest) openReport(latest);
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
  /** Whether some task's agent could take a reference to it: those of the projects it is linked to. */
  const referable = (c: DatabaseConnection) => local.some((p) => c.projects?.includes(p.id) && p.tasks.length > 0);
  const referReport = (c: DatabaseConnection) => (referable(c) ? (report: Report, at: HTMLElement) => refer(c, resultRef(t, c, report), at) : undefined);
  const fix = (c: DatabaseConnection) =>
    referable(c)
      ? (sql: string, message: string, at: HTMLElement) =>
          refer(c, {
            source: SOURCE,
            version: version(c),
            kind: "error",
            presentation: "code",
            alias: "sql:" + c.name,
            label: c.name + " · SQL",
            data: { connection: c.id, sql: clip(sql, 2048), error: clip(message, 1000), truncated: sql.length > 2048 || message.length > 1000 },
          }, at)
      : undefined;

  const asked = pending && entries.find(([c]) => c.id === (pending.connection ?? connection?.id));
  const target = asked ?? (pending && !pending.connection ? entries[0] : undefined);
  const resolve = async (decision: "read" | "once" | "deny") => {
    if (!pending || !target || !project || task === null) return;
    setResolving(true);
    setError("");
    try {
      const output = await db.resolve(project.id, task, target[0], pending.id, decision);
      if ("columns" in output && pending.operation) {
        const now = Date.now() / 1000;
        const sql = pending.operation.sql ?? "";
        const plain = pending.operation.paramsText === "[]";
        openReport(
          { connection: target[0].id, available: true, rows: null, elapsedMs: null, record: { id: pending.id, complete: true, parameterized: !plain, task, time: now, sql, action: pending.operation.action, success: true } },
          { id: pending.id, time: now, sql, result: output, reusable: plain && pending.operation.action === "query", parameterized: !plain },
        );
      }
    } catch (e) {
      onError(e);
    } finally {
      refresh();
      setResolving(false);
    }
  };
  const access = connection && entries.find(([c]) => c.id === connection.id);
  const grant = async (level: DatabaseAccess) => {
    setLevels(false);
    if (!project || task === null || !connection) return;
    try {
      if (!access) await db.link(project.id, connection.id);
      await db.grant(project.id, task, connection.id, level, level && pending && !pending.connection ? pending.id : undefined);
      changed();
    } catch (e) {
      onError(e);
    }
  };
  const agentOfTask = useMemo(() => {
    const writer = project?.tasks.find((x) => x.id === inView)?.agents.find((a) => a.role === "writer");
    return writer && inView !== null ? { task: inView, agent: writer.id } : null;
  }, [project, inView]);

  // ---- Room and keys ----

  useEffect(() => {
    if (!root.current) return;
    const watch = new ResizeObserver(([entry]) => setNarrow(entry.contentRect.width < NARROW));
    watch.observe(root.current);
    return () => watch.disconnect();
  }, []);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const mine = e.target === document.body || root.current?.contains(e.target as Node);
      if (!mine || composing(e) || !matches(e, "⌘P")) return;
      e.preventDefault();
      setQuick((on) => !on);
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);
  useEffect(() => {
    root.current?.querySelector('.db-tabbar [aria-selected="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [state.active, narrow]);
  const treeOpen = narrow ? drawer : state.tree;
  const toggleTree = () => (narrow ? setDrawer(!drawer) : setState((s) => ({ ...s, tree: !s.tree })));

  const titleOf = (doc: Doc) => {
    switch (doc.kind) {
      case "table": return doc.table;
      case "sql": return `${t("db.tabQuery")} ${doc.number}`;
      case "report": return `#${doc.task} · ${time(doc.time)}`;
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
    if (!c || !cat) return null;
    switch (doc.kind) {
      case "table":
        return (
          <TableView key={doc.id} doc={doc} update={(patch) => setState((s) => change(s, doc.id, patch))} connection={c} catalog={cat} active={on} tools={tools}
            onOpenTable={(table, filters) => openTable(c.id, table, filters)} onReference={referReport(c)} exportCsv={exportCsv} />
        );
      case "sql":
        return (
          <SqlView key={doc.id} doc={doc} update={(patch) => setState((s) => change(s, doc.id, patch))} connection={c} connections={connections} catalog={cat} active={on}
            saved={saved} onSave={save} onConnection={(id) => setState((s) => ({ ...change(s, doc.id, { connection: id, report: undefined }), connection: id }))}
            onReference={referReport(c)} onFix={fix(c)} exportCsv={exportCsv} />
        );
      case "report":
        return on && (
          <ReportView key={doc.id} doc={doc} update={(patch) => setState((s) => change(s, doc.id, patch))} connection={c} item={records.find((r) => r.record.id === doc.record)}
            project={project?.id ?? null} onEdit={(sql) => newSql(c.id, sql)} onReference={referReport(c)} exportCsv={exportCsv} />
        );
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
          <HistoryView key={doc.id} doc={doc} records={records} revision={activityRevision} onReport={openReport} onPick={(sql) => newSql(c.id, sql)} />
        );
    }
  };
  const dirty = closing && state.docs.find((d) => d.id === closing);
  const fresh = beside && latest && !seen.includes(latest.record.id) && !state.docs.some((d) => d.id === `report:${latest.record.id}`) ? latest : null;
  const freshName = connections.find((c) => c.id === fresh?.connection)?.name;
  return (
    <Db.Provider value={db}>
      <AgentOfTask.Provider value={agentOfTask}>
        <div className={`db-workspace${narrow ? " is-narrow" : ""}`} ref={root}>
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
              onReference={connection && referable(connection) ? (table, at) => refer(connection, connectionRef(connection, table), at) : undefined}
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
                  {active && active.kind !== "settings" && <><span className="dim"> / </span>{titleOf(active)}</>}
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
              {task !== null && (beside ? (
                <button className="icon-btn" title={t("db.expand")} aria-label={t("db.expand")} onClick={() => onExpand(true)}><Maximize2 size={14} strokeWidth={1.75} /></button>
              ) : (
                <button className="icon-btn" title={t("db.beside", { task: taskTitle && !taskTitle.untitled ? taskTitle.title : `#${task}` })} aria-label={t("db.beside", { task: `#${task}` })} onClick={() => onExpand(false)}><Columns2 size={14} strokeWidth={1.75} /></button>
              ))}
              <button className="icon-btn" title={t("common.collapse")} aria-label={t("common.collapse")} onClick={onClose}><X size={15} strokeWidth={1.75} /></button>
            </header>
            {state.docs.length > 0 && (
              <div className="db-tabbar">
                <div className="sp-tabs" role="tablist">
                  {state.docs.map((doc) => {
                    const Icon = ICONS[doc.kind];
                    const on = doc.id === state.active;
                    const edited = doc.kind === "table" && countEdits(doc.edits) > 0;
                    return (
                      <div key={doc.id} role="tab" tabIndex={0} aria-selected={on} title={titleOf(doc)} className={`sp-tab${on ? " is-on" : ""}${doc.kind === "table" && doc.passing ? " is-passing" : ""}`}
                        onClick={() => setState((s) => show(s, doc))}
                        onDoubleClick={() => doc.kind === "table" && setState((s) => change(s, doc.id, { passing: false }))}
                        onAuxClick={(e) => e.button === 1 && leave(doc)}
                        onKeyDown={(e) => e.target === e.currentTarget && (e.key === "Enter" || e.key === " ") && setState((s) => show(s, doc))}
                      >
                        <span className="sp-tab-ico"><Icon size={13} strokeWidth={1.75} /></span>
                        <span className="ellipsis">{titleOf(doc)}</span>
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
            {pending && target && beside && <ApprovalCard pending={pending} target={target} busy={resolving} resolve={(d) => void resolve(d)} />}
            {fresh && !pending && (
              <button className="db-latest" onClick={() => openReport(fresh)}>
                <ScanText size={13} strokeWidth={1.75} />
                <span className="ellipsis">{t("db.agentRead", { name: freshName ?? "" })} · {t("db.result", { count: fresh.rows ?? 0, ms: fresh.elapsedMs ?? 0 })}</span>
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
            {loaded && !active && (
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

/** What an agent read: its rows as they were then, and the statement it ran. */
function ReportView({ doc, update, connection, item, project, onEdit, onReference, exportCsv }: {
  doc: ReportDoc;
  update(patch: Partial<ReportDoc>): void;
  connection: DatabaseConnection;
  item?: Activity;
  project: string | null;
  onEdit(sql: string): void;
  onReference?(report: Report, at: HTMLElement): void;
  exportCsv(data: string): Promise<void>;
}) {
  const db = useDatabase();
  const t = useT();
  const [error, setError] = useState("");
  const { report } = doc;
  useEffect(() => {
    if (report || !item || project === null) return;
    let live = true;
    readReport(db, project, doc.task, item, t("db.expired")).then(
      (next) => live && update({ report: next }),
      (e) => live && setError(errorMessage(t, e)),
    );
    return () => {
      live = false;
    };
  }, [report, item?.record.id, project, db]);
  if (!report) return <div className="db-empty">{error || t(item ? "common.pleaseWait" : "db.expired")}</div>;
  return (
    <div className="db-doc">
      <div className="db-statement">
        <code className="selectable grow">{report.sql}</code>
        {report.parameterized && <small className="db-hint">{t("db.parametersOmitted")}</small>}
        {report.reusable && <button className="btn small" onClick={() => onEdit(report.sql)}>{t("db.openQuery")}</button>}
      </div>
      <ResultView connection={connection} report={report} live onChange={(next) => update({ report: next })} onReference={onReference} exportCsv={exportCsv} />
    </div>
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
