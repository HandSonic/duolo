// The SQL the workspace writes itself: a page of a table, its filters, the changes made in the grid. Every name is
// quoted and every value a literal in the database's dialect; nothing the user typed goes in as it is.
import type { DatabaseDriver, DatabaseTarget } from "./api";

type Dialect = Pick<DatabaseDriver, "kind" | "quote">;
export interface TableName { schema: string; table: string }
export interface Column {
  name: string;
  type: string;
  nullable: boolean;
  key: boolean;
  /** The column of another table its values are found in. */
  refers?: TableName & { column: string };
}

/** Rows asked for: the backend shows one fewer, and says there are more when it gets this many. */
const PAGE = 201;
const MYSQL = ["mysql", "mariadb", "tidb", "oceanbase", "starrocks", "doris"];
const POSTGRES = ["postgres", "cockroachdb", "greenplum", "yugabytedb", "kingbase", "gaussdb", "opengauss"];
const isMysql = (kind: string) => MYSQL.includes(kind);
const isPostgres = (kind: string) => POSTGRES.includes(kind);

/** Whether rows can be changed one at a time. ClickHouse, StarRocks and Doris have no ordinary UPDATE by key. */
export const editsRows = (kind: string) => !["clickhouse", "starrocks", "doris"].includes(kind);

export const quoteName = ({ quote: [start, end] }: Dialect, name: string) => start + name.split(end).join(end + end) + end;
export const tableName = (d: Dialect, { schema, table }: TableName) =>
  schema ? `${quoteName(d, schema)}.${quoteName(d, table)}` : quoteName(d, table);
/** Schemas that go without saying: the usual ones, and the connection's own database where a schema is a database. */
export const plainSchema = (schema: string, target?: DatabaseTarget) =>
  ["main", "public", "dbo", ""].includes(schema) || (!!target && (isMysql(target.kind) || target.kind === "clickhouse") && "database" in target && target.database === schema);

const isNumber = (type: string) => /^(?:u?int(?!erval)|(?:tiny|small|medium|big)int|serial|bigserial|numeric|decimal|number|real|float|double|money)/i.test(type);
export const isText = (type: string) => /char|text|string|clob|enum|uuid|json|xml/i.test(type);
/** Shown as hexadecimal, so what is shown can't be written back. */
export const isBinary = (type: string) => /blob|binary|bytea|^raw|^long raw|image/i.test(type);
export const alignsRight = isNumber;

export function literal(d: Dialect, value: string | null, type = ""): string {
  if (value === null) return "NULL";
  if (isNumber(type) && /^-?\d+(\.\d+)?$/.test(value)) return value;
  if (d.kind === "oracle" && /^(date|timestamp)/i.test(type)) {
    // Text is read by the session's own date format there.
    const at = /^(\d{4}-\d\d-\d\d)(?:[ T](\d\d:\d\d(?::\d\d(?:\.\d+)?)?.*))?$/.exec(value);
    if (at && !value.includes("'")) return at[2] ? `TIMESTAMP '${at[1]} ${at[2]}'` : `DATE '${at[1]}'`;
  }
  const text = value.split("'").join("''");
  if (value.includes("\\")) {
    // MySQL and ClickHouse read a backslash as an escape; PostgreSQL does in an E'' string, whatever its settings.
    if (isMysql(d.kind) || d.kind === "clickhouse") return `'${text.split("\\").join("\\\\")}'`;
    if (isPostgres(d.kind)) return `E'${text.split("\\").join("\\\\")}'`;
  }
  return d.kind === "sqlserver" ? `N'${text}'` : `'${text}'`;
}

export const OPERATORS = ["is", "isNot", "contains", "startsWith", "greater", "atLeast", "less", "atMost", "isNull", "isNotNull"] as const;
export type Operator = (typeof OPERATORS)[number];
export interface Filter { column: string; operator: Operator; value: string }
export const takesValue = (operator: Operator) => operator !== "isNull" && operator !== "isNotNull";

function condition(d: Dialect, { column, operator, value }: Filter, columns: Column[]) {
  const type = columns.find((c) => c.name === column)?.type ?? "";
  const name = quoteName(d, column);
  const compared = { is: "=", isNot: "<>", greater: ">", atLeast: ">=", less: "<", atMost: "<=" } as const;
  if (operator === "isNull") return `${name} IS NULL`;
  if (operator === "isNotNull") return `${name} IS NOT NULL`;
  if (operator !== "contains" && operator !== "startsWith") return `${name} ${compared[operator]} ${literal(d, value, type)}`;
  const strict = isPostgres(d.kind) || d.kind === "duckdb" || d.kind === "clickhouse";
  const text = !strict ? name : d.kind === "clickhouse" ? `toString(${name})` : `CAST(${name} AS ${d.kind === "duckdb" ? "VARCHAR" : "TEXT"})`;
  // ClickHouse, StarRocks and Doris have no ESCAPE: their escape character is the backslash.
  const slash = !editsRows(d.kind);
  // SQL Server also reads [abc] as a character class.
  const wildcards = d.kind === "sqlserver" ? /[%_![]/g : /[%_!]/g;
  const escaped = slash ? value.replace(/[%_\\]/g, "\\$&") : value.replace(wildcards, "!$&");
  // A backslash too: PostgreSQL's and MySQL's own escape character as long as ESCAPE names no other.
  const wild = escaped !== value || value.includes("\\");
  const pattern = `${operator === "contains" ? "%" : ""}${escaped}%`;
  return `${text} ${strict ? "ILIKE" : "LIKE"} ${literal(d, pattern)}${wild && !slash ? " ESCAPE '!'" : ""}`;
}

export interface Sort { column: string; down: boolean }
interface Read { table: TableName; columns: Column[]; filters: Filter[] }

const from = (d: Dialect, { table, columns, filters }: Read) =>
  `FROM ${tableName(d, table)}` + (filters.length ? ` WHERE ${filters.map((f) => condition(d, f, columns)).join(" AND ")}` : "");

/** One page of a table. In the order of its key when none is chosen, so that rows keep their place between pages. */
export function pageSql(d: Dialect, read: Read, sort: Sort | null, offset: number) {
  const keys = editsRows(d.kind) ? read.columns.filter((c) => c.key).map((c) => ({ column: c.name, down: false })) : [];
  const order = sort ? [sort, ...keys.filter((k) => k.column !== sort.column)] : keys;
  const standard = ["oracle", "sqlserver", "db2"].includes(d.kind);
  const by = order.map((s) => quoteName(d, s.column) + (s.down ? " DESC" : "")).join(", ") || (d.kind === "sqlserver" ? "(SELECT NULL)" : "");
  const page = standard ? `OFFSET ${offset} ROWS FETCH NEXT ${PAGE} ROWS ONLY` : `LIMIT ${PAGE}${offset ? ` OFFSET ${offset}` : ""}`;
  return `SELECT * ${from(d, read)}${by ? ` ORDER BY ${by}` : ""} ${page}`;
}
export const countSql = (d: Dialect, read: Read) => `SELECT COUNT(*) ${from(d, read)}`;

/** The changes made in a table's grid and not saved yet. A row is known by the values of its key as they were read, so
 *  a change stays with its row on another page or in another order. */
export interface Edits {
  changed: Record<string, Record<string, string | null>>;
  /** What the changed values were when they were read: another value there by now is somebody else's change. */
  was: Record<string, Record<string, string | null>>;
  removed: string[];
  added: { id: string; values: Record<string, string | null> }[];
}
export const NO_EDITS: Edits = { changed: {}, was: {}, removed: [], added: [] };
export const rowKey = (values: (string | null)[]) => JSON.stringify(values);
export const countEdits = (e: Edits) => Object.keys(e.changed).filter((k) => !e.removed.includes(k)).length + e.removed.length + e.added.length;

/** The row a key (`rowKey`) stands for. */
function whereKey(d: Dialect, columns: Column[], key: string) {
  const keys = columns.filter((c) => c.key);
  const values = JSON.parse(key) as (string | null)[];
  if (!keys.length || values.length !== keys.length || values.includes(null)) throw new Error("a row without a key can't be changed");
  return keys.map((c, i) => `${quoteName(d, c.name)} = ${literal(d, values[i], c.type)}`).join(" AND ");
}

/** Rows asked for at once, to see whether they are still as they were read. */
const CHECKED = 100;
/** The changed rows that are no longer as they were read, or gone. Values are compared as they are shown, which holds
 *  for every type; a database's own `=` doesn't (floating point, JSON). */
export async function movedRows(d: Dialect, table: TableName, columns: Column[], edits: Edits, ask: (sql: string) => Promise<{ rows: (string | null)[][] }>) {
  const moved = new Set<string>();
  const keys = columns.filter((c) => c.key).map((c) => c.name);
  let left = Object.keys(edits.changed).filter((key) => !edits.removed.includes(key));
  while (left.length) {
    const some = left.slice(0, CHECKED);
    // Each column once, a changed key too.
    const read = [...new Set([...keys, ...some.flatMap((key) => Object.keys(edits.changed[key]))])];
    const list = read.map((c) => quoteName(d, c)).join(", ");
    const { rows } = await ask(`SELECT ${list} FROM ${tableName(d, table)} WHERE ${some.map((key) => `(${whereKey(d, columns, key)})`).join(" OR ")}`);
    const found = new Map(rows.map((row) => [rowKey(row.slice(0, keys.length)), row]));
    for (const key of some) {
      const now = found.get(key);
      const was = edits.was[key] ?? {};
      if (now && Object.keys(edits.changed[key]).some((c) => now[read.indexOf(c)] !== was[c])) moved.add(key);
    }
    // An answer has room for only so much: the others are asked for again, until none of them comes.
    const missing = some.filter((key) => !found.has(key));
    if (missing.length === some.length) missing.forEach((key) => moved.add(key));
    left = [...(missing.length === some.length ? [] : missing), ...left.slice(CHECKED)];
  }
  return moved;
}

export interface Change { sql: string; kind: "changed" | "removed" | "added"; key: string }
/** One statement for each row: removed first, to make room for what is added. */
export function changesSql(d: Dialect, table: TableName, columns: Column[], edits: Edits): Change[] {
  const name = tableName(d, table);
  const type = (column: string) => columns.find((c) => c.name === column)?.type;
  const where = (key: string) => whereKey(d, columns, key);
  const none = isMysql(d.kind) ? "() VALUES ()" : "DEFAULT VALUES";
  return [
    ...edits.removed.map((key): Change => ({ kind: "removed", key, sql: `DELETE FROM ${name} WHERE ${where(key)}` })),
    ...Object.entries(edits.changed)
      .filter(([key]) => !edits.removed.includes(key))
      .map(([key, values]): Change => ({
        kind: "changed",
        key,
        sql: `UPDATE ${name} SET ${Object.entries(values).map(([c, v]) => `${quoteName(d, c)} = ${literal(d, v, type(c))}`).join(", ")} WHERE ${where(key)}`,
      })),
    ...edits.added.map(({ id, values }): Change => {
      const set = Object.entries(values);
      const row = `(${set.map(([c]) => quoteName(d, c)).join(", ")}) VALUES (${set.map(([c, v]) => literal(d, v, type(c))).join(", ")})`;
      return { kind: "added", key: id, sql: `INSERT INTO ${name} ${set.length ? row : none}` };
    }),
  ];
}

/** What is left once a change is saved. */
export function without(edits: Edits, { kind, key }: Change): Edits {
  if (kind === "added") return { ...edits, added: edits.added.filter((r) => r.id !== key) };
  const { [key]: _, ...changed } = edits.changed;
  const { [key]: __, ...was } = edits.was;
  return { ...edits, changed, was, removed: edits.removed.filter((k) => k !== key) };
}

/** Asks for a table's foreign keys of one column: the column, then the schema, table and column it refers to. SQLite
 *  gives the table's own statement instead (`sqliteKeys`). Null where Duolo doesn't know how to ask. */
export function keysSql(d: Dialect, t: TableName): string | null {
  const table = literal(d, t.table);
  const schema = literal(d, t.schema);
  if (d.kind === "sqlite") return `SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = ${table}`;
  if (isPostgres(d.kind))
    return (
      "SELECT a.attname, n.nspname, f.relname, b.attname FROM pg_catalog.pg_constraint k " +
      "JOIN pg_catalog.pg_class r ON r.oid = k.conrelid JOIN pg_catalog.pg_namespace m ON m.oid = r.relnamespace " +
      "JOIN pg_catalog.pg_class f ON f.oid = k.confrelid JOIN pg_catalog.pg_namespace n ON n.oid = f.relnamespace " +
      "JOIN pg_catalog.pg_attribute a ON a.attrelid = r.oid AND a.attnum = k.conkey[1] " +
      "JOIN pg_catalog.pg_attribute b ON b.attrelid = f.oid AND b.attnum = k.confkey[1] " +
      `WHERE k.contype = 'f' AND array_length(k.conkey, 1) = 1 AND m.nspname = ${schema} AND r.relname = ${table}`
    );
  if (isMysql(d.kind) && editsRows(d.kind))
    return (
      "SELECT MAX(column_name), MAX(referenced_table_schema), MAX(referenced_table_name), MAX(referenced_column_name) " +
      `FROM information_schema.key_column_usage WHERE table_schema = ${schema} AND table_name = ${table} ` +
      "AND referenced_table_name IS NOT NULL GROUP BY constraint_name HAVING COUNT(*) = 1"
    );
  if (d.kind === "sqlserver")
    return (
      "SELECT MAX(COL_NAME(c.parent_object_id, c.parent_column_id)), MAX(OBJECT_SCHEMA_NAME(c.referenced_object_id)), " +
      "MAX(OBJECT_NAME(c.referenced_object_id)), MAX(COL_NAME(c.referenced_object_id, c.referenced_column_id)) " +
      `FROM sys.foreign_key_columns c WHERE c.parent_object_id = OBJECT_ID(${literal(d, tableName(d, t))}) ` +
      "GROUP BY c.constraint_object_id HAVING COUNT(*) = 1"
    );
  return null;
}

/** The foreign keys of one column in a SQLite table's statement, as `keysSql` gives the others'. */
export function sqliteKeys(ddl: string): string[][] {
  // Keep quoted names and strings whole: neither their punctuation nor their words are SQL here.
  const tokens = ddl.match(/--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:[^']|'')*(?:'|$)|"(?:[^"]|"")*(?:"|$)|`(?:[^`]|``)*(?:`|$)|\[[^\]]*(?:\]|$)|[\w$\u0080-\u{10ffff}]+|[(),]/gu) ?? [];
  const parts = tokens.filter((s) => !s.startsWith("--") && !s.startsWith("/*"));
  const bare = (s: string) => {
    if (s.startsWith("[")) return s.slice(1, -1);
    return /^['"`]/.test(s) ? s.slice(1, -1).split(s[0] + s[0]).join(s[0]) : s;
  };
  const keys: string[][] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < parts.length; i++) {
    const token = parts[i];
    if (token === "(") depth++;
    if (token === ")") depth--;
    if (depth !== 1) continue;
    if (token === "(" || token === ",") start = i + 1;
    // A truncated statement may end in the middle of the referenced name.
    if (!/^references$/i.test(token) || !parts[i + 2]) continue;
    // A column's own REFERENCES, or a separate [CONSTRAINT name] FOREIGN KEY (column).
    let column = parts[start];
    const key = /^constraint$/i.test(column) ? start + 2 : start;
    if (/^foreign$/i.test(parts[key])) {
      if (i !== key + 5 || !/^key$/i.test(parts[key + 1]) || parts[key + 2] !== "(" || parts[key + 4] !== ")") continue;
      column = parts[key + 3];
    }
    const target = parts[i + 2] === "(";
    if (target && parts[i + 4] !== ")") continue;
    keys.push([bare(column), "main", bare(parts[i + 1]), target ? bare(parts[i + 3]) : ""]);
  }
  return keys;
}

const SKIPPED = /^(?:\s+|(?:--|#)[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/|\()+/;
/** Whether a statement changes something, by its first word. The server decides in the end: this only says so earlier. */
export function writes(sql: string) {
  const first = /^[a-z]+/i.exec(sql.replace(SKIPPED, ""))?.[0].toLowerCase();
  return !!first && !["select", "with", "show", "explain", "describe", "desc", "values", "table", "pragma", "from", "summarize"].includes(first);
}

/** What a `;` ends no statement in: strings, names and comments. MySQL also escapes with a backslash and comments after `#`. */
const TOKENS = /--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:[^']|'')*(?:'|$)|"(?:[^"]|"")*(?:"|$)|`[^`]*(?:`|$)|(\$\w*\$)[\s\S]*?(?:\1|$)|;/g;
// SQLite also quotes a name up to the first closing bracket. Elsewhere brackets can hold expressions.
const SQLITE_TOKENS = new RegExp(String.raw`\[[^\]]*(?:\]|$)|${TOKENS.source}`, "g");
const MYSQL_TOKENS = /--[^\n]*|#[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:[^'\\]|\\[\s\S]|'')*(?:'|$)|"(?:[^"\\]|\\[\s\S]|"")*(?:"|$)|`[^`]*(?:`|$)|;/g;

/** Where each statement starts and ends. */
function statements(kind: string, sql: string): [number, number][] {
  const found: [number, number][] = [];
  // A block of code has them inside; it is run as a whole.
  if (/^(?:begin|declare|do|create(?:\s+or\s+(?:replace|alter))?\s+(?:procedure|proc|function|trigger|package))\b/i.test(sql.replace(SKIPPED, ""))) return [[0, sql.length]];
  let at = 0;
  const tokens = kind === "sqlite" ? SQLITE_TOKENS : isMysql(kind) ? MYSQL_TOKENS : TOKENS;
  for (const m of sql.matchAll(tokens)) {
    if (m[0] !== ";") continue;
    found.push([at, m.index!]);
    at = m.index! + 1;
  }
  found.push([at, sql.length]);
  return found.filter(([a, b]) => sql.slice(a, b).trim());
}

/** Drop comments for display without removing comment markers inside SQL strings and quoted names. */
export function withoutComments(sql: string) {
  return sql.replace(TOKENS, (token) => token.startsWith("--") || token.startsWith("/*") ? " " : token);
}

/** What "Run" runs: the selected text, or the statement the cursor is in or right after. */
export function statementAt(kind: string, sql: string, start: number, end: number) {
  if (start !== end) return sql.slice(start, end).trim();
  const all = statements(kind, sql);
  const here = all.find(([, b]) => start <= b + 1) ?? all[all.length - 1];
  return here ? sql.slice(...here).trim() : "";
}

/** What a write would do to rows there are: the statement that finds them, and what each of its columns becomes. */
export interface Effect { table: string; sql: string; set: { column: string; value: string | null }[]; removes: boolean }

/** Reads a plain `UPDATE t SET a = 'x', b = 1 WHERE …` or `DELETE FROM t WHERE …`. Null for anything else: a value that
 *  is worked out, a join, a LIMIT or a statement for all rows can't be told without running it. */
export function effectOf(kind: string, statement: string): Effect | null {
  const sql = statement.trim().replace(/;\s*$/, "");
  const slash = isMysql(kind);
  const strings = slash ? /'(?:[^'\\]|''|\\[\s\S])*'/.source : /'(?:[^']|'')*'/.source;
  const names = /"(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\]|[\p{L}_][\p{L}\p{N}_$]*/u.source;
  // Words, strings and signs, without spaces; a comment or anything unknown ends it here.
  const token = new RegExp(`\\s*(${strings}|${names}|\\d+(?:\\.\\d+)?|<>|[<>!]=|[-+*/%=<>().,])`, "uy");
  const tokens: { text: string; at: number }[] = [];
  let depth = 0;
  while (token.lastIndex < sql.length) {
    const m = token.exec(sql);
    if (!m || (m[1] === "-" && sql[token.lastIndex] === "-") || (m[1] === "/" && sql[token.lastIndex] === "*")) return null;
    tokens.push({ text: m[1], at: token.lastIndex - m[1].length });
  }
  const word = (i: number) => tokens[i]?.text.toLowerCase();
  let at = 0;
  const name = () => {
    const from = tokens[at]?.at;
    if (!isName(tokens[at]?.text)) return null;
    at++;
    while (word(at) === "." && isName(tokens[at + 1]?.text)) at += 2;
    return sql.slice(from, tokens[at - 1].at + tokens[at - 1].text.length);
  };
  const removes = word(0) === "delete" && word(1) === "from";
  if (!removes && word(0) !== "update") return null;
  at = removes ? 2 : 1;
  const table = name();
  if (!table) return null;
  const set: Effect["set"] = [];
  if (!removes) {
    if (word(at++) !== "set") return null;
    for (;;) {
      const column = name();
      if (!column || word(at++) !== "=") return null;
      const minus = word(at) === "-";
      if (minus) at++;
      const value = tokens[at++]?.text;
      if (value === undefined) return null;
      if (/^\d/.test(value)) set.push({ column: bareName(column), value: (minus ? "-" : "") + value });
      else if (minus) return null;
      else if (value.startsWith("'")) {
        const text = value.slice(1, -1).replace(/''/g, "'");
        if (slash && text.includes("\\")) return null;
        set.push({ column: bareName(column), value: text });
      } else if (value.toLowerCase() === "null") set.push({ column: bareName(column), value: null });
      else return null;
      if (word(at) !== ",") break;
      at++;
    }
  }
  if (word(at) !== "where" || !tokens[at + 1]) return null;
  for (let i = at + 1; i < tokens.length; i++) {
    if (word(i) === "(") depth++;
    if (word(i) === ")" && --depth < 0) return null;
    if (!depth && ["order", "limit", "returning", "from", "output", "union", "group", "having", "option"].includes(word(i)!)) return null;
  }
  return depth ? null : { table, set, removes, sql: `SELECT * FROM ${table} ${sql.slice(tokens[at].at)}` };
}
const isName = (text?: string) => !!text && /^["`[\p{L}_]/u.test(text) && !/^(set|where|from|only|as|using)$/i.test(text);
/** The last part of a name, as the database lists it. */
function bareName(name: string) {
  const last = /("(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\]|[^."`[\]]+)$/u.exec(name)![1];
  return /^["`[]/.test(last) ? last.slice(1, -1).replace(/""/g, '"') : last;
}
