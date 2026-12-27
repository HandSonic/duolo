// A built-in plugin's page in the main area of the window (`pages`, plugins/views.tsx): it covers the area, or takes
// the right part of it with the open task on the left. One at a time; it stays mounted while tasks are switched.
import { useCallback, useEffect, useRef, useState } from "react";
import type { View } from "../App";
import { api, type NativeView, type Project, type Task } from "../lib/api";
import { useViews } from "../lib/bundledPlugins";
import { useActivityRevision } from "../lib/pluginActivity";
import { panelContext } from "../lib/pluginContext";
import { requestSidePanel } from "../lib/sidePanel";
import { referTo } from "../lib/taskReferences";
import { PAGES } from "../plugins/views";
import type { Reference } from "../ui";

interface Shown {
  view: NativeView;
  /** The project it was opened for; null for the whole app, or beside a task. */
  project: string | null;
  full: boolean;
  opened: number;
}

const WIDTH_KEY = "duolo.pageWidth";
const HALF = 0.5;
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
      if (name === null || (!keep && beside !== null && s?.view === name && !s.full)) return null;
      return { view: name, project: beside === null ? project : null, full: beside === null, opened: (s?.opened ?? 0) + 1 };
    });
  }, []);
  /** Covers the task, going on with its project, or shows it on the left again. */
  const expand = useCallback((full: boolean, project: string | null) => {
    if (!full && task.current !== null) requestSidePanel(task.current, { type: "close" });
    setState((s) => s && { ...s, full, project: full ? project : null });
  }, []);
  // Turned off, or not in this build: the task has the room for itself.
  const views = useViews();
  const shown = state && views.has(state.view) && PAGES.has(state.view) ? { ...state, full: state.full || current === null } : null;
  return {
    shown,
    width,
    open,
    expand,
    close: useCallback(() => setState(null), []),
    drag: useCallback((delta: number) => setWidth((w) => clamp(w - delta)), []),
    even: useCallback(() => setWidth(HALF), []),
  };
}

export function PluginPage({ page, projects, current, onOpenTask }: {
  page: ReturnType<typeof usePluginPage>;
  projects: Project[];
  current: { task: Task; project: string } | null;
  onOpenTask(task: number): void;
}) {
  const { view, full, project, opened } = page.shown!;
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
  return (
    <section className="plugin-page" style={full ? undefined : { width: `${page.width * 100}%` }}>
      <Page
        key={view}
        ctx={panelContext(plugin)}
        project={projects.find((p) => p.id === scope)}
        projects={projects}
        task={task}
        beside={!full && task !== null}
        activityRevision={activityRevision}
        opened={opened}
        exportCsv={api.exportCsv}
        onReference={onReference}
        onExpand={expand}
        onClose={page.close}
      />
    </section>
  );
}
