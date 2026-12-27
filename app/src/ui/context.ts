// What a built-in plugin's panel gets from Duolo: calls made as the plugin, which go through the plugin host's
// capability check like a plugin program's requests.
import type { ReactNode } from "react";
import type { Project } from "../lib/api";

export interface PanelContext {
  /** The plugin this panel belongs to. */
  plugin: string;
  /** Any plugin method by name (see `duolo_plugin_api::protocol::method`). */
  call<T = unknown>(method: string, params: unknown): Promise<T>;
  /** One of the plugin's own commands (`command/run`), its arguments as one JSON object. */
  command<T = unknown>(name: string, args?: unknown): Promise<T>;
  /** One of the plugin's own commands with its arguments as they are, for commands that take plain strings. */
  run<T = unknown>(name: string, args: string[]): Promise<T>;
}

/** What a built-in plugin's window gets (`views` in `plugins/<folder>/index.tsx`): its context, and the project
 *  (and task) when opened for one, from a project's menu or a task's toolbar; none from the bottom of the sidebar. */
export interface PluginWindowProps {
  ctx: PanelContext;
  project?: Project;
  task?: number | null;
  /** The user's projects, in the sidebar's order. */
  projects?: Project[];
  /** Lets the user look through Duolo's logs and send them to its developers; the number they got, or null. */
  sendLogs?(): Promise<string | null>;
  onDone(): void;
}

/** What a built-in plugin's page gets (`pages` in `plugins/<folder>/index.tsx`). It takes the main area of the window,
 *  or the right part of it with the open task on the left. It stays mounted while the user switches tasks, and
 *  between the two layouts. */
export interface PluginPageProps {
  ctx: PanelContext;
  /** The project it is for: the one it was opened from, or that of the task beside it. */
  project?: Project;
  /** The user's projects, in the sidebar's order. */
  projects: Project[];
  /** The open task, also while the page covers it; null when none is open or its agent can't use plugins. */
  task: number | null;
  /** Whether that task is in view, on the left. */
  beside: boolean;
  /** Beside the task, but only as a strip at the window's edge: the page stays mounted and draws that strip. */
  folded: boolean;
  /** Changes only when the task's plugin produced new activity or the window resumed. */
  activityRevision: number;
  /** Counts the times the page was asked for from the task's toolbar. */
  opened: number;
  exportCsv(data: string): Promise<void>;
  /** Adds a reference to a task's composer and shows that task beside the page. */
  onReference(task: number, ref: Reference): void;
  /** Sends a message to an agent and shows its task on the left. False when it wasn't sent; the user was told why. */
  onAsk(ask: PageAsk): Promise<boolean>;
  /** Puts the keyboard in the message box of the task beside the page. */
  onFocusTask(): void;
  /** Covers the task, or shows it on the left again. */
  onExpand(full: boolean): void;
  /** Puts the page away as a strip at the window's edge, or gives it its room back. */
  onFold(folded: boolean): void;
  onClose(): void;
}

/** What the user asks an agent from a page. */
export interface PageAsk {
  text: string;
  refs: Reference[];
  /** A task of theirs, or a new one: in a project, or a quick task of its own (`project: null`). */
  to: { task: number } | { project: string | null };
  /** Runs once the task exists and before its agent reads the message, e.g. to let it use what is referred to. */
  prepare?(project: string, task: number): Promise<void>;
}

/** Something a plugin shows in the conversation of a task, where it happened. */
export interface ChatCard {
  id: string;
  /** Unix milliseconds. */
  at: number;
  body: ReactNode;
}

/** User-selected context is always reviewed in the composer. A provider cannot submit it. */
export interface Reference {
  label: string;
  /** Stable within a provider. Version is the opaque resource identity, never its address. */
  id?: string;
  source?: string;
  kind?: string;
  summary?: string;
  createdAt?: number;
  version?: string;
  presentation?: "text" | "table" | "code";
  /** A short, display-only hint for terminal references. */
  alias?: string;
  data: Record<string, unknown>;
}
export type ContextChoice = Reference | { label: string; load(): Promise<ContextChoice[]>; search?(term:string):Promise<ContextChoice[]>; more?:boolean };

export interface TaskSource {
  /** Omit this for panels that only publish activity, so they stay out of the picker. */
  choices?(): Promise<ContextChoice[]>;
  /** Already known items for inline search, without opening any resources. */
  suggestions?: ContextChoice[];
  /** A short, task-local activity link beside the composer. */
  activity?: string;
  /** Temporary failure. Preserve drafts but suspend use of these resources until recovery. */
  unavailable?: string;
  /** Active resource versions. Retired references are removed from unsent and recent selections. */
  source?: string;
  versions?: string[];
  attention?: boolean;
  /** Results shown in the task's chat, each after what the agent had done by then. */
  cards?: ChatCard[];
  /** What waits for the user's answer, at the end of the chat. */
  asking?: ReactNode;
  /** A control beside the button that adds references, in the chat's input. */
  control?: ReactNode;
}

export interface PluginTaskProps {
  ctx: PanelContext;
  project: string;
  task: number;
  /** The agent that writes in it. */
  agent: number | null;
  open: boolean;
  /** Changes only when this task's plugin produced new activity or the window resumed. */
  activityRevision: number;
  onSource(source: TaskSource | null): void;
  onReference(ref: Reference): void;
  exportCsv(data: string): Promise<void>;
  onManage(): void;
  onClose(): void;
}
