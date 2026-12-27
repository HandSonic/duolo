// A built-in plugin's page in the main area of the window (`pages`, plugins/views.tsx): it covers the area, or takes
// the right part of it with the open task on the left, folded away to a strip at the edge when the task needs the room.
// One at a time; it stays mounted while tasks are switched and between these.
import { useCallback, useEffect, useRef, useState } from "react";
import type { View } from "../App";
import { api, type NativeView, type Project, type Task } from "../lib/api";
import { useViews } from "../lib/bundledPlugins";
import { useActivityRevision } from "../lib/pluginActivity";
import { panelContext } from "../lib/pluginContext";
import { requestSidePanel } from "../lib/sidePanel";
import { focusTask, referTo } from "../lib/taskReferences";
import { PAGES } from "../plugins/views";
import type { PageAsk, Reference } from "../ui";

interface Shown {
  view: NativeView;
  /** The project it was opened for; null for the whole app, or beside a task. */
  project: string | null;
  full: boolean;
  folded: boolean;
  opened: number;
}

const WIDTH_KEY = "duolo.pageWidth";
const HALF = 0.5;
/** Dragged narrower than this it folds away. */
const FOLDS = 0.2;
/** The page's share of the main area, beside a task. */
const clamp = (width: number) => Math.min(0.78, Math.max(0.3, width));
function savedWidth() {
  try {
    const width = Number(localStorage.getItem(WIDTH_KEY));
    return width ? clamp(width) : 0.56;
  } catch {
    return 0.56;
  }
}

export function usePluginPage(view: View, current: number | null) {
  const [state, setState] = useState<Shown | null>(null);
  const [width, setWidth] = useState(savedWidth);
  const task = useRef(current);
  task.current = current;
  /** Where the divider is dragged to, also past where it stops, and the width before. */
  const dragged = useRef({ at: width, before: width });
  useEffect(() => {
    try {
      localStorage.setItem(WIDTH_KEY, String(width));
    } catch {
      // Not remembered: it still holds until Duolo restarts.
    }
  }, [width]);
  // Opening a task shows it on the left; opening another of the app's own pages puts this one away.
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    if (view.kind === "task") setState((s) => s && { ...s, full: false, project: null });
    else if (view.kind !== "empty") setState(null);
  }, [view]);
  /** With a task: beside it, and put away when it is there already, unless it is to be kept. */
  const open = useCallback((name: NativeView | null, project: string | null, beside: number | null, keep = false) => {
    if (beside !== null) requestSidePanel(beside, { type: "close" });
    setState((s) => {
      if (name === null || (!keep && beside !== null && s?.view === name && !s.full && !s.folded)) return null;
      return { view: name, project: beside === null ? project : null, full: beside === null, folded: false, opened: (s?.opened ?? 0) + 1 };
    });
  }, []);
  /** Covers the task, going on with its project, or shows it on the left again. */
  const expand = useCallback((full: boolean, project: string | null) => {
    if (!full && task.current !== null) requestSidePanel(task.current, { type: "close" });
    setState((s) => s && { ...s, full, folded: false, project: full ? project : null });
  }, []);
  const fold = useCallback((folded: boolean) => {
    if (!folded && task.current !== null) requestSidePanel(task.current, { type: "close" });
    setState((s) => s && { ...s, folded });
  }, []);
  // Turned off, or not in this build: the task has the room for itself.
  const views = useViews();
  const covers = !!state && (state.full || current === null);
  const shown = state && views.has(state.view) && PAGES.has(state.view) ? { ...state, full: covers, folded: state.folded && !covers } : null;
  return {
    shown,
    width,
    open,
    expand,
    fold,
    close: useCallback(() => setState(null), []),
    grab: useCallback(() => (dragged.current = { at: width, before: width }), [width]),
    drag: useCallback((delta: number) => {
      const { at, before } = dragged.current;
      dragged.current.at = at - delta;
      if (at - delta >= FOLDS) return setWidth(clamp(at - delta));
      setWidth(before);
      setState((s) => s && { ...s, folded: true });
    }, []),
    even: useCallback(() => setWidth(HALF), []),
  };
}

export function PluginPage({ page, projects, current, onOpenTask, onAsk }: {
  page: ReturnType<typeof usePluginPage>;
  projects: Project[];
  current: { task: Task; project: string } | null;
  onOpenTask(task: number): void;
  onAsk(ask: PageAsk): Promise<boolean>;
}) {
  const { view, full, folded, project, opened } = page.shown!;
  const plugin = useViews().get(view)!;
  // Another computer's task has no tool session: its agent can't use plugins.
  const task = current && !current.task.host ? current.task.id : null;
  const activityRevision = useActivityRevision(plugin, task);
  const scope = project ?? (full ? null : (current?.project ?? null));
  const Page = PAGES.get(view)!;
  const around = current?.project ?? null;
  const setFull = page.expand;
  const expand = useCallback((full: boolean) => setFull(full, around), [setFull, around]);
  const onReference = useCallback(
    (to: number, ref: Reference) => {
      referTo(to, ref);
      if (to !== task) onOpenTask(to);
      else expand(false);
    },
    [task, onOpenTask, expand],
  );
  const ask = useCallback(
    async (message: PageAsk) => {
      if (!(await onAsk(message))) return false;
      // The task it went to may be in view already: opening it again changes nothing.
      setFull(false, null);
      return true;
    },
    [onAsk, setFull],
  );
  return (
    <section className={`plugin-page${folded ? " is-folded" : ""}`} style={full || folded ? undefined : { width: `${page.width * 100}%` }}>
      <Page
        key={view}
        ctx={panelContext(plugin)}
        project={projects.find((p) => p.id === scope)}
        projects={projects}
        task={task}
        beside={!full && task !== null}
        folded={folded}
        activityRevision={activityRevision}
        opened={opened}
        exportCsv={api.exportCsv}
        onReference={onReference}
        onAsk={ask}
        onFocusTask={() => task !== null && focusTask(task)}
        onExpand={expand}
        onFold={page.fold}
        onClose={page.close}
      />
    </section>
  );
}
