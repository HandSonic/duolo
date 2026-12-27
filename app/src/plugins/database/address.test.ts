import { expect, it } from "vitest";
import { parseDatabaseUrl, withoutPassword } from "./address";
import type { DatabaseDriver } from "./api";

const driver = (kind: string, defaultPort: number | null, more: Partial<DatabaseDriver> = {}): DatabaseDriver => ({
  kind,
  name: kind,
  defaultPort,
  tlsPort: null,
  parameter: "?",
  quote: ['"', '"'],
  databaseOptional: false,
  client: null,
  extensions: [],
  schemes: [kind],
  ...more,
});

it("takes a relative SQLite path from the project's folder, and never from the file system's root", () => {
  const drivers = [driver("sqlite", null)];
  expect(parseDatabaseUrl("sqlite:./data.db", "/shop", drivers)).toEqual({ kind: "sqlite", path: "/shop/data.db" });
  expect(parseDatabaseUrl("sqlite:./data.db", "", drivers)).toBeNull();
  expect(parseDatabaseUrl("sqlite:/abs/data.db", "", drivers)).toEqual({ kind: "sqlite", path: "/abs/data.db" });
  expect(parseDatabaseUrl("sqlite:/abs/50%_off.db", "", drivers)).toEqual({ kind: "sqlite", path: "/abs/50%_off.db" });
  expect(parseDatabaseUrl("sqlite+aiosqlite:////abs/data.db", "/shop", drivers)).toEqual({ kind: "sqlite", path: "/abs/data.db" });
  expect(parseDatabaseUrl("sqlite+aiosqlite:///data.db", "/shop", drivers)).toEqual({ kind: "sqlite", path: "/shop/data.db" });
});

it("shows an address without its password", () => {
  for (const url of [
    "jdbc:db2://db:50000/SHOP:password=s3cret;user=app;",
    "jdbc:sqlserver://db;user=app; password = s3cret;encrypt=true",
    "jdbc:mysql://db/shop?user=app&password=s3cret",
    "postgres://app:s3cret@db/shop",
  ])
    expect(withoutPassword(url)).not.toContain("s3cret");
});

it("follows a MySQL address that turns TLS off", () => {
  const drivers = [driver("mysql", 3306)];
  expect(parseDatabaseUrl("jdbc:mysql://db.example/shop?useSSL=false", "", drivers)).toMatchObject({ tls: false });
  expect(parseDatabaseUrl("jdbc:mysql://db.example/shop", "", drivers)).toMatchObject({ tls: true });
});

it("reads an Oracle URL's path as the service name, on the default port when it has none", () => {
  const drivers = [driver("oracle", 1521)];
  expect(parseDatabaseUrl("oracle://app:secret@db.example/ORCLPDB1", "", drivers)).toEqual({
    kind: "oracle",
    host: "db.example",
    port: "1521",
    database: "ORCLPDB1",
    user: "app",
    password: "secret",
    tls: true,
  });
});

it("reads the ways a SQL Server address is written", () => {
  const drivers = [driver("sqlserver", 1433, { schemes: ["sqlserver", "mssql"] })];
  const shop = { kind: "sqlserver", host: "db.example", port: "1433", database: "shop", user: "app", password: "p;w" };
  const read = (url: string) => parseDatabaseUrl(url, "", drivers);
  expect(read("mssql://app:p%3Bw@db.example/shop")).toEqual({ ...shop, tls: true });
  expect(read("mssql+pyodbc://app:p%3Bw@db.example/shop?driver=ODBC+Driver+18&TrustServerCertificate=true")).toEqual({ ...shop, tls: false });
  expect(read("jdbc:sqlserver://db.example:1433;databaseName=shop;user=app;password=pw;encrypt=true")).toEqual({ ...shop, password: "pw", tls: true });
  expect(read("sqlserver://db.example;database=shop;user=app;password=pw;encrypt=false")).toEqual({ ...shop, password: "pw", tls: false });
  expect(read("sqlserver://db.example;database=shop;user=app;password={p;w};encrypt=false")).toEqual({ ...shop, tls: false });
  expect(read("sqlserver://db.example;password={a}};b=c};database=shop;user=app")).toEqual({ ...shop, password: "a};b=c", tls: true });
  expect(read("sqlserver://db.example;password={open;database=shop;user=app")).toEqual({ ...shop, password: "{open", tls: true });
  expect(withoutPassword("sqlserver://db.example;password={a}};b};user=app")).toBe("sqlserver://db.example;password=••••;user=app");
  expect(read("postgres://app@db.example/shop")).toBeNull();
});

it("reads the addresses Chinese databases, Db2 and DuckDB write", () => {
  const drivers = [
    driver("dameng", 5236, { schemes: ["dm", "dameng"], databaseOptional: true }),
    driver("kingbase", 54321, { schemes: ["kingbase8", "kingbase"] }),
    driver("db2", 50000),
    driver("duckdb", null),
  ];
  const read = (url: string) => parseDatabaseUrl(url, "/shop", drivers);
  expect(read("jdbc:dm://10.0.0.5:5236?schema=ERP&user=SYSDBA&password=pw")).toMatchObject({ kind: "dameng", host: "10.0.0.5", database: "ERP", user: "SYSDBA", password: "pw" });
  expect(read("dm://SYSDBA:pw@localhost")).toMatchObject({ kind: "dameng", port: "5236", database: "", tls: false });
  expect(read("jdbc:kingbase8://db.example/shop?user=system")).toMatchObject({ kind: "kingbase", port: "54321", database: "shop", user: "system" });
  expect(read("jdbc:db2://db.example:50001/SHOP:user=app;password=pw;sslConnection=false;")).toEqual({
    kind: "db2",
    host: "db.example",
    port: "50001",
    database: "SHOP",
    user: "app",
    password: "pw",
    tls: false,
  });
  expect(read("db2://app:pw@db.example/SHOP")).toMatchObject({ database: "SHOP", user: "app", port: "50000" });
  expect(read("jdbc:duckdb:./shop.duckdb")).toEqual({ kind: "duckdb", path: "/shop/shop.duckdb" });
});

it("takes the HTTP port for a ClickHouse address, whichever port it names", () => {
  const drivers = [driver("clickhouse", 8123, { tlsPort: 8443 })];
  expect(parseDatabaseUrl("clickhouse://app@localhost:9000/logs", "", drivers)).toMatchObject({ port: "8123", tls: false });
  expect(parseDatabaseUrl("clickhouse://app@db.example/logs", "", drivers)).toMatchObject({ port: "8443", tls: true });
});
