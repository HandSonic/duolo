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
export interface SqlDoc { id: string; kind: "sql"; connection: string; sql: string; number: number; report?: Report }
/** What an agent read. */
export interface ReportDoc { id: string; kind: "report"; connection: string; task: number; record: string; time: number; report?: Report }
export interface SettingsDoc { id: string; kind: "settings"; connection: string }
export interface HistoryDoc { id: string; kind: "history"; connection: string }
export interface AddDoc { id: string; kind: "add"; connection: null }
export type Doc = TableDoc | SqlDoc | ReportDoc | SettingsDoc | HistoryDoc | AddDoc;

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

export const change = (state: Open, id: string, patch: Partial<TableDoc> | Partial<SqlDoc> | Partial<ReportDoc>): Open => ({
  ...state,
  docs: state.docs.map((d) => (d.id === id ? ({ ...d, ...patch } as Doc) : d)),
});
