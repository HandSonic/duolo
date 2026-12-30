import type { DatabaseConnection, DatabaseResult } from "./api";
import type { Reference } from "../../ui";

import type { Translate } from "../../i18n";

export const SOURCE = "database";
/** Where each connection led when last seen, and how many times that changed: what refers to it by an earlier target
 *  has expired, for every part of the window alike. */
const seen = new Map<string, { target: string; generation: number }>();
export function stamped<C extends DatabaseConnection>(c: C): C {
  const target = JSON.stringify(c.target);
  const last = seen.get(c.id);
  const generation = !last ? 0 : last.target === target ? last.generation : last.generation + 1;
  seen.set(c.id, { target, generation });
  return { ...c, generation };
}
export const version = (c: DatabaseConnection) => JSON.stringify([c.id, c.generation ?? 0]);

// Slice only at valid UTF-16 boundaries so the serialized reference can cross IPC.
export function clip(value: string, limit: number) {
  return value.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, "");
}
export const time = (at: number) => new Date(at * 1000).toLocaleTimeString();

export interface Report {
  selected?: number[];
  id: string;
  sql: string;
  result: DatabaseResult;
  time: number;
  reusable: boolean;
  incompleteSql?: boolean;
  parameterized?: boolean;
  /** Where this page of the rows begins, and the pages before it did. */
  starts?: number[];
  /** The record its first page came from, when this is a later one. */
  record?: string;
}

export function connectionRef(c: DatabaseConnection, table?: { schema: string; table: string }): Reference {
  return {
    source: SOURCE,
    version: version(c),
    id: JSON.stringify([c.id, table?.schema, table?.table]),
    kind: table ? "table" : "connection",
    alias: "db:" + [c.name, table?.table].filter(Boolean).join("."),
    label: [c.name, table?.schema, table?.table].filter(Boolean).join(" · "),
    data: { connection: c.id, dialect: c.target.kind, ...table },
  };
}

/** Keep the user in control of what leaves the panel. Never attach an entire result implicitly. */
export function sample(c: DatabaseConnection, report: Report, selection: number[]) {
  const { columns, rows } = report.result;
  const indices = selection.length ? selection : rows.map((_, i) => i);
  // Rows picked one by one are whole whatever else there is: only what is cut in them counts.
  const partial = !selection.length && report.result.truncated;
  const cut = report.result.cut?.some(([row]) => indices.includes(row));
  const data: (string | null)[][] = [];
  const names = columns.slice(0, 24).map((name) => clip(name, 80));
  let clipped = columns.some((name, i) => name !== names[i]);
  for (const i of indices.slice(0, 10)) {
    const cells = rows[i].slice(0, names.length).map((value) => {
      if (value === null || value.length <= 256) return value;
      clipped = true;
      return clip(value, 256) + "…";
    });
    if (JSON.stringify([...data, cells]).length > 6000) {
      if (!data.length) {
        clipped = true;
        while (JSON.stringify([cells]).length > 6000) {
          cells.pop();
          names.pop();
        }
        data.push(cells);
      }
      break;
    }
    data.push(cells);
  }
  return {
    connection: c.id,
    dialect: c.target.kind,
    sql: clip(report.sql, 2048),
    columns: names,
    rows: data,
    selected: indices.length,
    affected: report.result.affected,
    parametersOmitted: report.parameterized || undefined,
    truncated: partial || !!cut || clipped || report.sql.length > 2048 || indices.length > data.length || !!report.incompleteSql,
  };
}

export function csv(result: DatabaseResult, indices: number[]) {
  const rows = indices.length ? indices.map((i) => result.rows[i]) : result.rows;
  const cell = (value: string | null) => {
    const raw = value ?? "";
    const safe = /^\s*[=+\-@]|^[\t\r\n]/.test(raw) && !/^-?\d+(\.\d+)?$/.test(raw) ? "'" + raw : raw;
    return '"' + safe.replace(/"/g, '""') + '"';
  };
  return "\ufeff" + [result.columns, ...rows].map((row) => row.map(cell).join(",")).join("\r\n");
}

/** Plot numeric measures only. Nulls, identifiers beyond JS precision and mixed values stay in the grid. */
export function measures({ columns, rows }: DatabaseResult) {
  if (!rows.length) return [];
  return columns.flatMap((_, i) => {
    if (!i && columns.length > 1) return [];
    const values = rows.map((row) => {
      const text = row[i]?.trim();
      if (!text || !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(text)) return NaN;
      return Number(text);
    });
    return values.every((n) => Number.isFinite(n) && Math.abs(n) <= Number.MAX_SAFE_INTEGER) ? [{ i, values }] : [];
  });
}

/** Which columns hold only numbers, to line them up. */
export function alignsNumbers({ columns, rows }: DatabaseResult) {
  return columns.map((_, i) => rows.length > 0 && rows.every((r) => r[i] === null || /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(r[i]!)));
}

/** The longest query handed over whole: as long as one an agent may suggest in its place. */
export const QUERY_LIMIT = 16384;
/** A query the user is writing, as text: what it returned stays here. Its number tells an agent which one to change. */
export function queryRef(c: DatabaseConnection, name: string, number: number, sql: string): Reference {
  return {
    source: SOURCE,
    version: version(c),
    id: JSON.stringify([c.id, "query", number]),
    kind: "query",
    presentation: "code",
    alias: `query:${number}`,
    label: `${c.name} · ${name}`,
    data: { connection: c.id, dialect: c.target.kind, query: number, sql: clip(sql, QUERY_LIMIT), truncated: sql.length > QUERY_LIMIT },
  };
}

export function resultRef(t: Translate, c: DatabaseConnection, report: Report): Reference {
  const data = sample(c, report, report.selected ?? []);
  const count = t("db.sample", { n: data.rows.length, total: data.selected });
  return {
    source: SOURCE,
    version: version(c),
    id: JSON.stringify([report.id, report.selected ?? []]),
    kind: "result",
    createdAt: report.time,
    presentation: "table",
    summary: count,
    alias: "result:" + c.name,
    label: `${c.name} · ${time(report.time)} · ${count}${data.truncated ? " · " + t("db.limited") : ""}`,
    data,
  };
}
