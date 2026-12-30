import { expect, it } from "vitest";
import { changesSql, countEdits, effectOf, movedRows, NO_EDITS, keysSql, literal, pageSql, sqliteKeys, statementAt, without, writes, type Column, type Edits } from "./sql";

const pg = { kind: "postgres", quote: ['"', '"'] as [string, string] };
const mysql = { kind: "mysql", quote: ["`", "`"] as [string, string] };
const mssql = { kind: "sqlserver", quote: ["[", "]"] as [string, string] };
const oracle = { kind: "oracle", quote: ['"', '"'] as [string, string] };
const click = { kind: "clickhouse", quote: ["`", "`"] as [string, string] };
const col = (name: string, type: string, key = false): Column => ({ name, type, key, nullable: !key });
const columns = [col("id", "bigint", true), col("name", "text"), col("total", "numeric(10,2)")];
const table = { schema: "public", table: "orders" };

it("keeps a value inside its literal, however the dialect reads quotes and backslashes", () => {
  expect(literal(pg, "it's")).toBe("'it''s'");
  expect(literal(pg, "\\' OR 1=1 --")).toBe("E'\\\\'' OR 1=1 --'");
  expect(literal(mysql, "\\' OR 1=1 --")).toBe("'\\\\'' OR 1=1 --'");
  expect(literal(mssql, "é")).toBe("N'é'");
  expect(literal(pg, null)).toBe("NULL");
  expect(literal(pg, "5", "integer")).toBe("5");
  expect(literal(pg, "5", "interval")).toBe("'5'");
  expect(literal(pg, "12", "bigint")).toBe("12");
  expect(literal(pg, "12; DROP TABLE t", "bigint")).toBe("'12; DROP TABLE t'");
  expect(literal(oracle, "2024-05-01 10:20:30", "DATE")).toBe("TIMESTAMP '2024-05-01 10:20:30'");
});

it("asks for a page in the order of the key, or the chosen one with the key after it", () => {
  const read = { table, columns, filters: [] };
  expect(pageSql(pg, read, null, 0)).toBe('SELECT * FROM "public"."orders" ORDER BY "id" LIMIT 201');
  expect(pageSql(pg, read, { column: "total", down: true }, 200)).toBe('SELECT * FROM "public"."orders" ORDER BY "total" DESC, "id" LIMIT 201 OFFSET 200');
  expect(pageSql(mssql, { ...read, columns: [col("a", "int")] }, null, 0)).toBe(
    "SELECT * FROM [public].[orders] ORDER BY (SELECT NULL) OFFSET 0 ROWS FETCH NEXT 201 ROWS ONLY",
  );
  // ClickHouse would sort the whole table.
  expect(pageSql(click, read, null, 0)).toBe("SELECT * FROM `public`.`orders` LIMIT 201");
});

it("filters with what was typed as a value, wildcards included", () => {
  const where = (d: typeof pg, filters: Parameters<typeof pageSql>[1]["filters"]) => /WHERE (.*?)(?: ORDER BY| LIMIT)/.exec(pageSql(d, { table, columns, filters }, null, 0))![1];
  expect(where(pg, [{ column: "total", operator: "atLeast", value: "5" }, { column: "name", operator: "isNull", value: "" }])).toBe('"total" >= 5 AND "name" IS NULL');
  expect(where(pg, [{ column: "name", operator: "contains", value: "50%" }])).toBe("CAST(\"name\" AS TEXT) ILIKE '%50!%%' ESCAPE '!'");
  expect(where(mysql, [{ column: "name", operator: "startsWith", value: "a'b" }])).toBe("`name` LIKE 'a''b%'");
  expect(where(click, [{ column: "name", operator: "contains", value: "a_b" }])).toBe("toString(`name`) ILIKE '%a\\\\_b%'");
  // On its own a backslash would be LIKE's escape character.
  expect(where(pg, [{ column: "name", operator: "contains", value: "C:\\Users" }])).toBe("CAST(\"name\" AS TEXT) ILIKE E'%C:\\\\Users%' ESCAPE '!'");
  expect(where(mysql, [{ column: "name", operator: "contains", value: "C:\\Users" }])).toBe("`name` LIKE '%C:\\\\Users%' ESCAPE '!'");
});

it("treats an opening bracket in a SQL Server text filter as a literal", () => {
  const where = (d: typeof pg, value: string, operator: "contains" | "startsWith" = "contains") => {
    const filters = [{ column: "name", operator, value }];
    return pageSql(d, { table, columns, filters }, null, 0);
  };
  expect(where(mssql, "[xy]")).toContain("[name] LIKE N'%![xy]%' ESCAPE '!'");
  expect(where(mssql, "![a_b]%", "startsWith")).toContain("[name] LIKE N'!!![a!_b]!%%' ESCAPE '!'");
  expect(where(pg, "[xy]")).toContain("ILIKE '%[xy]%' ORDER BY");
});

it("writes one statement for each changed row, by the key as it was read", () => {
  const edits: Edits = {
    changed: { '["7"]': { id: "8", name: null }, '["9"]': { name: "x" } },
    was: { '["7"]': { id: "7", name: "seven" }, '["9"]': { name: "nine" } },
    removed: ['["9"]'],
    added: [{ id: "n1", values: { name: "new" } }, { id: "n2", values: {} }],
  };
  const changes = changesSql(pg, table, columns, edits);
  expect(changes.map((c) => c.sql)).toEqual([
    'DELETE FROM "public"."orders" WHERE "id" = 9',
    'UPDATE "public"."orders" SET "id" = 8, "name" = NULL WHERE "id" = 7',
    'INSERT INTO "public"."orders" ("name") VALUES (\'new\')',
    'INSERT INTO "public"."orders" DEFAULT VALUES',
  ]);
  expect(countEdits(edits)).toBe(4);
  const left = changes.reduce(without, edits);
  expect(countEdits(left)).toBe(0);
  expect(left.was).toEqual({});
});

it("finds the changed rows that aren't as they were read any more", async () => {
  const key = (i: number) => `["${i}"]`;
  const all = Array.from({ length: 250 }, (_, i) => i);
  const edits: Edits = {
    ...NO_EDITS,
    changed: Object.fromEntries(all.map((i) => [key(i), { name: "new" }])),
    was: Object.fromEntries(all.map((i) => [key(i), { name: i === 3 ? null : `n${i}` }])),
    removed: [key(9)],
  };
  // 4 was changed, 5 set to NULL, 6 is gone. An answer holds 60 rows at most.
  const now = (i: number) => (i === 4 ? "theirs" : i === 3 || i === 5 ? null : `n${i}`);
  const asked: string[] = [];
  const moved = await movedRows(pg, table, columns, edits, async (sql) => {
    asked.push(sql);
    const ids = [...sql.matchAll(/"id" = (\d+)/g)].map((m) => +m[1]).filter((i) => i !== 6);
    return { rows: ids.slice(0, 60).map((i) => [String(i), now(i)]) };
  });
  expect([...moved].sort()).toEqual([key(4), key(5), key(6)]);
  expect(asked[0]).toMatch(/^SELECT "id", "name" FROM "public"\."orders" WHERE \("id" = 0\) OR \("id" = 1\)/);
  expect(asked.join()).not.toContain('"id" = 9)');
  // A changed key is read once.
  const rekeyed: Edits = { ...NO_EDITS, changed: { [key(1)]: { id: "8", name: "x" } }, was: { [key(1)]: { id: "1", name: "n1" } } };
  const read = async (sql: string) => {
    expect(sql).toMatch(/^SELECT "id", "name" FROM /);
    return { rows: [["1", "n1"]] };
  };
  expect((await movedRows(pg, table, columns, rekeyed, read)).size).toBe(0);
});

it("never changes rows it can't tell apart", () => {
  const edits: Edits = { ...NO_EDITS, changed: { "[]": { name: "x" } } };
  expect(() => changesSql(pg, table, [col("name", "text")], edits)).toThrow();
  expect(() => changesSql(pg, table, columns, { ...edits, changed: { "[null]": { name: "x" } } })).toThrow();
});

it("finds the foreign keys in a SQLite table's statement", () => {
  const ddl = `CREATE TABLE "order items" (
    id INTEGER PRIMARY KEY, -- REFERENCES nothing
    order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    price NUMERIC(10, 2) CHECK (price > 0),
    "sku id" TEXT REFERENCES "sku table",
    a INT, b INT,
    CONSTRAINT x FOREIGN KEY (a) REFERENCES first ("a"),
    FOREIGN KEY (a, b) REFERENCES both (a, b))`;
  expect(sqliteKeys(ddl).sort()).toEqual([["a", "main", "first", "a"], ["order_id", "main", "orders", "id"], ["sku id", "main", "sku table", ""]]);
  expect(keysSql(click, table)).toBeNull();
});

it("keeps SQLite foreign keys separate from quoted text and punctuation", () => {
  const ddl = `CREATE TABLE logs (
    note TEXT DEFAULT 'it''s REFERENCES fake(id), -- not a comment',
    "order,id" INTEGER REFERENCES "order--items"("item,id"),
    owner INTEGER,
    CHECK(note <> 'FOREIGN KEY (note) REFERENCES fake(id)'),
    FOREIGN KEY(owner) REFERENCES users(id))`;
  expect(sqliteKeys(ddl).sort()).toEqual([
    ["order,id", "main", "order--items", "item,id"],
    ["owner", "main", "users", "id"],
  ]);
  expect(sqliteKeys(ddl.slice(0, ddl.indexOf(", --"))), "truncated literal").toEqual([]);
  expect(sqliteKeys(ddl.slice(0, ddl.indexOf("--items"))), "truncated table name").toEqual([]);
  expect(sqliteKeys("CREATE TABLE t (cafe TEXT, cafe\u0301 INTEGER REFERENCES users(id))")).toEqual([
    ["cafe\u0301", "main", "users", "id"],
  ]);
});

it("runs the statement at the cursor, not the ones around it", () => {
  const sql = "SELECT ';' AS a;\n-- one; two\nSELECT 2;\nUPDATE t SET a = 1";
  expect(statementAt("postgres", sql, 3, 3)).toBe("SELECT ';' AS a");
  expect(statementAt("postgres", sql, sql.indexOf("2;") + 2, sql.indexOf("2;") + 2)).toBe("-- one; two\nSELECT 2");
  expect(statementAt("postgres", sql, sql.length, sql.length)).toBe("UPDATE t SET a = 1");
  expect(statementAt("postgres", sql, 0, 6)).toBe("SELECT");
  expect(statementAt("postgres", "SELECT 1;\n", 10, 10)).toBe("SELECT 1");
  expect(statementAt("postgres", "BEGIN a; b; END;", 0, 0)).toBe("BEGIN a; b; END;");
  const escaped = "SELECT 'it\\'s; one' # two; three\n; SELECT 2";
  expect(statementAt("mysql", escaped, 3, 3)).toBe("SELECT 'it\\'s; one' # two; three");
  expect(writes("-- note\n(SELECT 1)")).toBe(false);
  expect(writes("/* x */ delete from t")).toBe(true);
});

it("keeps semicolons inside SQLite bracketed names without treating arrays as names", () => {
  const first = "SELECT 100 AS [Amount; USD], '[;]' AS [Tax; %]";
  const sql = first + "; SELECT 2";
  for (const at of [0, sql.indexOf("USD"), first.length]) expect(statementAt("sqlite", sql, at, at)).toBe(first);
  expect(statementAt("sqlite", sql, sql.length, sql.length)).toBe("SELECT 2");
  expect(statementAt("sqlite", sql, 0, 6)).toBe("SELECT");
  const array = "SELECT ARRAY[']', ';']; SELECT 2";
  expect(statementAt("postgres", array, 0, 0)).toBe("SELECT ARRAY[']', ';']");
});

it("tells what a plain write would change, and nothing it can't be sure of", () => {
  expect(effectOf("postgres", `UPDATE shop."Orders" SET status = 'it''s done', "total" = -1.5, note = NULL WHERE id IN (SELECT id FROM late) AND x <> 'a;b';`)).toEqual({
    table: `shop."Orders"`,
    sql: `SELECT * FROM shop."Orders" WHERE id IN (SELECT id FROM late) AND x <> 'a;b'`,
    set: [{ column: "status", value: "it's done" }, { column: "total", value: "-1.5" }, { column: "note", value: null }],
    removes: false,
  });
  expect(effectOf("mysql", "delete from `a b`.t where x = 'it\\'s'")).toEqual({ table: "`a b`.t", sql: "SELECT * FROM `a b`.t where x = 'it\\'s'", set: [], removes: true });
  for (const sql of [
    "UPDATE t SET a = 1", // every row
    "UPDATE t SET a = a + 1 WHERE id = 1",
    "UPDATE t SET a = 1 + 2 WHERE id = 1",
    "UPDATE t SET a = now() WHERE id = 1",
    "UPDATE t SET a = 'x' || b WHERE id = 1",
    "UPDATE t SET a = 1 FROM u WHERE u.id = t.id",
    "UPDATE t x SET a = 1 WHERE x.id = 1",
    "UPDATE t SET a = 1 WHERE id = 1 ORDER BY id LIMIT 1",
    "DELETE FROM t WHERE id = 1 RETURNING id",
    "DELETE FROM t WHERE id = 1 -- AND a = 2",
    "DELETE FROM t WHERE id = 1; DROP TABLE t",
    "DELETE FROM t WHERE (id = 1",
    "INSERT INTO t VALUES (1)",
  ]) expect(effectOf("postgres", sql), sql).toBeNull();
  expect(effectOf("mysql", "UPDATE t SET a = 'x\\n' WHERE id = 1")).toBeNull();
});
