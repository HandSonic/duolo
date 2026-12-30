// What is open in the database page, one tab each. Kept outside the page, so closing it loses no SQL and no changes.
import { NO_EDITS, type Edits, type Filter, type Sort, type TableName } from "./sql";
import type { Report } from "./analysis";

export interface TableDoc extends TableName {
  id: string;
  kind: "table";
  connection: string;
  /** Only looked at: the next table opened takes its place. */
  passing: boolean;
  structure: boolean;
  filters: Filter[];
  sort: Sort | null;
  hidden: string[];
  edits: Edits;
}
/** `offer`: an agent's suggestion it was opened for. */
export interface SqlDoc { id: string; kind: "sql"; connection: string; sql: string; number: number; report?: Report; offer?: string }
/** One result on the analysis page. */
export interface Block {
  id: string;
  connection: string;
  /** The connection's `version` when it was read: leading elsewhere now, it is no longer this one's data. */
  version: string;
  title: string;
  measure?: string;
  /** Unix milliseconds. */
  at: number;
  /** The user put it there; the others an agent read. */
  mine?: boolean;
  report: Report;
}
/** Everything read in one conversation, by its agent or put there by the user, as one page. `gone`: results taken out
 *  again, which aren't fetched a second time. `requested`: a result asked for but not yet fetched. */
export interface AnalysisDoc { id: string; kind: "analysis"; connection: null; task: number; blocks: Block[]; gone: string[]; requested?: string }
/** What a write waiting for the user would change. */
export interface PreviewDoc { id: string; kind: "preview"; connection: string; task: number; request: string; sql: string }
export interface SettingsDoc { id: string; kind: "settings"; connection: string }
export interface HistoryDoc { id: string; kind: "history"; connection: string }
export interface AddDoc { id: string; kind: "add"; connection: null }
export type Doc = TableDoc | SqlDoc | AnalysisDoc | PreviewDoc | SettingsDoc | HistoryDoc | AddDoc;

export interface Open { docs: Doc[]; active: string | null; connection: string; tree: boolean; numbers: number }
export let kept: Open = { docs: [], active: null, connection: "", tree: true, numbers: 0 };
export const keep = (open: Open) => void (kept = open);
/** Tests only. */
export const forget = () => keep({ docs: [], active: null, connection: "", tree: true, numbers: 0 });

export const tableDoc = (connection: string, { schema, table }: TableName, filters: Filter[] = [], passing = true): TableDoc => ({
  id: `table:${connection}:${JSON.stringify([schema, table, filters])}`,
  kind: "table",
  connection,
  schema,
  table,
  filters,
  passing,
  structure: false,
  sort: null,
  hidden: [],
  edits: NO_EDITS,
});

export const analysisId = (task: number) => `analysis:${task}`;
/** A page keeps this many results, the oldest given up first. */
const BLOCKS = 40;
/** Adds results to the conversation's page, making it when there is none. `back`: one asked for, even if taken out. */
export function addBlocks(state: Open, task: number, blocks: Block[], back?: string): Open {
  const id = analysisId(task);
  const doc: AnalysisDoc = state.docs.find((d): d is AnalysisDoc => d.id === id) ?? { id, kind: "analysis", connection: null, task, blocks: [], gone: [] };
  const fresh = blocks.filter((b) => !doc.blocks.some((x) => x.id === b.id));
  const all = [...doc.blocks, ...fresh].sort((a, b) => a.at - b.at);
  // An older result explicitly opened from history shouldn't be evicted as soon as it arrives.
  const requested = back ?? doc.requested;
  const drop = new Set(all.filter((b) => b.id !== requested).slice(0, Math.max(0, all.length - BLOCKS)).map((b) => b.id));
  const gone = [...doc.gone.filter((x) => x !== back), ...drop];
  const next = { ...doc, blocks: all.filter((b) => !drop.has(b.id)), gone, requested: all.some((b) => b.id === requested) ? undefined : requested };
  return { ...state, docs: state.docs.some((d) => d.id === id) ? state.docs.map((d) => (d.id === id ? next : d)) : [...state.docs, next] };
}

/** Changes the page's results as they are now, not as they were when the change was begun. */
export const changeBlocks = (state: Open, task: number, update: (blocks: Block[]) => Block[]): Open => ({
  ...state,
  docs: state.docs.map((d) => {
    if (d.kind !== "analysis" || d.task !== task) return d;
    const blocks = update(d.blocks);
    return { ...d, blocks, gone: [...d.gone, ...d.blocks.filter((b) => !blocks.some((x) => x.id === b.id)).map((b) => b.id)] };
  }),
});

/** Opens a document, or shows it when it is open. One only looked at gives its place to another. */
export function show(state: Open, doc: Doc): Open {
  const connection = doc.connection ?? state.connection;
  const at = state.docs.findIndex((d) => d.id === doc.id);
  if (at >= 0) return { ...state, connection, active: doc.id };
  const passing = doc.kind === "table" && doc.passing ? state.docs.findIndex((d) => d.kind === "table" && d.passing) : -1;
  const docs = passing < 0 ? [...state.docs, doc] : state.docs.map((d, i) => (i === passing ? doc : d));
  return { ...state, docs, connection, active: doc.id };
}

export function close(state: Open, id: string): Open {
  const at = state.docs.findIndex((d) => d.id === id);
  if (at < 0) return state;
  const docs = state.docs.filter((d) => d.id !== id);
  const next = state.active === id ? (docs[Math.min(at, docs.length - 1)] ?? null) : null;
  return { ...state, docs, active: state.active === id ? (next?.id ?? null) : state.active, connection: next?.connection ?? state.connection };
}

export const change = (state: Open, id: string, patch: Partial<TableDoc> | Partial<SqlDoc>): Open => ({
  ...state,
  docs: state.docs.map((d) => (d.id === id ? ({ ...d, ...patch } as Doc) : d)),
});
