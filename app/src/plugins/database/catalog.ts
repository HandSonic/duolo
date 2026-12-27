// What a connection has: its tables and their columns, read once and kept until refreshed.
import type { DatabaseApi, DatabaseConnection, DatabaseDriver } from "./api";
import { keysSql, quoteName, sqliteKeys, type Column, type TableName } from "./sql";

export interface TablePage { tables: TableName[]; more: boolean }
/** SQLite's order in the key (1, 2, …), or whether it is part of it. */
const yes = (v: string | null | undefined) => !!v && !/^(0|f|false|no|n)$/i.test(v);

export class Catalog {
  private pages = new Map<string, Promise<TablePage>>();
  private described = new Map<string, Promise<Column[]>>();
  private watching = new Set<() => void>();
  constructor(private db: DatabaseApi, readonly connection: DatabaseConnection, readonly driver: DatabaseDriver) {}

  /** Keeps an answer, but not a failure: asked again it may work. */
  private once<T>(kept: Map<string, Promise<T>>, key: string, ask: () => Promise<T>) {
    let answer = kept.get(key);
    if (!answer) {
      answer = ask();
      kept.set(key, answer);
      answer.catch(() => kept.get(key) === answer && kept.delete(key));
    }
    return answer;
  }

  /** The tables whose name has `search` in it, a page at a time. */
  page(search: string, offset: number): Promise<TablePage> {
    return this.once(this.pages, JSON.stringify([search.toLowerCase(), offset]), async () => {
      const r = await this.db.run(this.connection.id, { action: "schema", search, offset });
      const tables = r.rows.map(([schema, table]) => ({ schema: schema ?? "", table: table ?? "" }));
      return { tables, more: r.truncated && tables.length > 0 };
    });
  }

  async tables(search: string) {
    const all = await this.page("", 0);
    // All of them are known: no need to ask for each letter typed.
    if (!all.more) return all.tables.filter((t) => t.table.toLowerCase().includes(search.toLowerCase()));
    return (await this.page(search, 0)).tables;
  }

  columns(table: TableName): Promise<Column[]> {
    return this.once(this.described, JSON.stringify([table.schema, table.table]), async () => {
      const rows: (string | null)[][] = [];
      for (;;) {
        const r = await this.db.run(this.connection.id, { action: "schema", ...table, offset: rows.length });
        rows.push(...r.rows);
        if (!r.truncated || !r.rows.length) break;
      }
      const sqlite = this.driver.kind === "sqlite";
      const columns = rows.map(([name, type, nullable, key]): Column => ({
        name: name ?? "",
        type: type ?? "",
        // SQLite says whether it may not be null, the others whether it may.
        nullable: sqlite ? !yes(nullable) : yes(nullable),
        key: yes(key),
      }));
      const sql = keysSql(this.driver, table);
      // Only for following a value to its row: a table can be shown without.
      const keys = sql ? await this.db.run(this.connection.id, { action: "query", sql, offset: 0 }).then((r) => (sqlite ? sqliteKeys(r.rows[0]?.[0] ?? "") : r.rows), () => []) : [];
      for (const [column, schema, name, target] of keys) {
        const own = columns.find((c) => c.name === column);
        if (own && name) own.refers = { schema: schema ?? "", table: name, column: target ?? "" };
      }
      return columns;
    });
  }

  /** Asks for a table's columns, and the list of tables, again. */
  refresh(table?: TableName) {
    this.pages.clear();
    if (table) this.described.delete(JSON.stringify([table.schema, table.table]));
    else this.described.clear();
    this.watching.forEach((ask) => ask());
  }

  /** Calls `ask` whenever the list of tables is to be read again. */
  watch(ask: () => void) {
    this.watching.add(ask);
    return () => void this.watching.delete(ask);
  }

  /** A name as a statement needs it: as it is when plain and in the case the database keeps names in. */
  write = (name: string) => {
    const upper = ["oracle", "dameng", "db2"].includes(this.driver.kind);
    const plain = upper ? /^[A-Z][A-Z0-9_]*$/ : /^[a-z_][a-z0-9_]*$/;
    return plain.test(name) && !/^(order|user|group|table|select|from|where|index|key|check|default|references|values|desc|asc|limit|to|in|is|on|as|by)$/i.test(name) ? name : quoteName(this.driver, name);
  };
}
