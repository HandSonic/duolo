// Reading a database's address into the connection form's fields.
import type { DatabaseDriver } from "./api";

export type Kind = DatabaseDriver["kind"];

/** The connection form's fields; an address is taken apart into them too. */
export interface Fields {
  kind: Kind;
  host: string;
  port: string;
  database: string;
  user: string;
  password: string;
  path: string;
  tls: boolean;
  /** Whether it goes through an SSH server; the rest is kept while this is off. */
  ssh: boolean;
  sshHost: string;
  sshPort: string;
  sshUser: string;
  sshKey: string;
  sshPassword: string;
}

export const EMPTY: Omit<Fields, "kind" | "port"> = {
  host: "localhost",
  database: "",
  user: "",
  password: "",
  path: "",
  tls: false,
  ssh: false,
  sshHost: "",
  sshPort: "",
  sshUser: "",
  sshKey: "",
  sshPassword: "",
};

/** The port a database listens on by default; some have another for TLS. */
export const usualPort = (driver: DatabaseDriver | undefined, tls: boolean) => String((tls && driver?.tlsPort) || driver?.defaultPort || "");

export const isLocal = (host: string) => ["localhost", "127.0.0.1", "::1", "[::1]", ""].includes(host.trim().toLowerCase());

/** Splits an address like `postgres://user:password@host:port/db?sslmode=disable` into the form's fields; `null`
 *  when it can't be read. A relative path of a file (SQLite, DuckDB) is taken from the project's folder (`root`); without one (the
 *  window for every connection) it can't be read, never taken from the file system's root. */
export function parseDatabaseUrl(text: string, root: string, drivers: DatabaseDriver[]): Partial<Fields> | null {
  const url = text.trim().replace(/^jdbc:/i, "");
  // `mssql+pyodbc://…` names a client library too.
  const scheme = /^([a-z][a-z0-9]*)(\+[a-z0-9_]+)?:/i.exec(url)?.[1]?.toLowerCase();
  const driver = scheme ? drivers.find((d) => d.schemes.includes(scheme)) : undefined;
  if (!driver) return null;
  const { kind } = driver;
  if (driver.defaultPort === null) {
    // With a client library named it is SQLAlchemy's form, where the path starts after the third slash.
    const start = /^[a-z0-9]+(\+[a-z0-9_]+:(\/\/\/?)?|:(\/\/)?)/i;
    let path = url.replace(start, "").replace(/\?.*$/, "");
    try {
      path = decodeURIComponent(path);
    } catch {
      // A `%` of the file's own name: as it is written then.
    }
    if (!path) return null;
    if (!/^([/\\]|[a-z]:)/i.test(path)) {
      if (!root) return null;
      path = `${root.replace(/[/\\]$/, "")}/${path.replace(/^\.[/\\]/, "")}`;
    }
    return { kind, path };
  }
  // SQL Server's own form keeps everything after the host in properties: `sqlserver://host:1433;database=shop;user=app`.
  // Db2's puts them after the database: `db2://host:50000/shop:user=app;password=…;`.
  const parts = kind === "db2" ? url.replace(/^(db2:\/\/[^/]+\/[^:;?]+):/i, "$1;") : url;
  const [address, ...properties] = kind === "sqlserver" || kind === "db2" ? (parts.match(/(?:=\s*\{(?:[^}]|\}\})*\}|[^;])+/g) ?? [""]) : [url];
  let parsed: URL;
  let part: (v: string) => string;
  try {
    parsed = new URL(address);
    decodeURIComponent(parsed.pathname + parsed.username + parsed.password);
    part = decodeURIComponent;
  } catch {
    return null;
  }
  const host = parsed.hostname.replace(/^\[(.*)\]$/, "$1");
  if (!host) return null;
  const options = new Map([...parsed.searchParams].map(([k, v]) => [k.toLowerCase(), v]));
  for (const property of properties) {
    const at = property.indexOf("=");
    if (at <= 0) continue;
    const value = property.slice(at + 1).trim();
    // One with a `;` or `}` in it is written in braces, the `}` twice.
    const braced = /^\{(.*)\}$/.exec(value)?.[1].replace(/\}\}/g, "}");
    options.set(property.slice(0, at).trim().toLowerCase(), braced ?? value);
  }
  const option = (...names: string[]) => names.map((n) => options.get(n)).find((v) => v !== undefined) ?? "";
  const ssl = option("sslmode", "ssl-mode", "ssl", "usessl", "encrypt", "secure", "sslconnection").toLowerCase();
  const off = ["disable", "disabled", "false", "0", "off", "no", "optional"].includes(ssl);
  // With TLS on the certificate is always verified: an address that says not to can only mean it off.
  const unverified = option("trustservercertificate").toLowerCase() === "true";
  const tls = off || unverified ? false : ssl ? true : !isLocal(host);
  // ClickHouse's native protocol has ports of its own; Duolo speaks to it over HTTP.
  const port = kind === "clickhouse" && ["9000", "9440"].includes(parsed.port) ? "" : parsed.port;
  return {
    kind,
    host,
    port: port || usualPort(driver, tls),
    database: part(parsed.pathname.replace(/^\//, "")) || option("database", "databasename", "initial catalog", ...(kind === "dameng" ? ["schema"] : [])),
    user: part(parsed.username) || option("user", "username", "uid"),
    password: part(parsed.password) || option("password", "pwd"),
    tls,
  };
}

/** An address as it is shown, without its password. */
export const withoutPassword = (url: string) =>
  url.replace(/(\/\/[^:/@]+):[^@]*@/, "$1:••••@").replace(/([;?&:]\s*(?:password|pwd)\s*=\s*)(\{(?:[^}]|\}\})*\}|[^;&]*)/gi, "$1••••");
