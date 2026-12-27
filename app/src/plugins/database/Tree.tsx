import { useEffect, useRef, useState } from "react";
import { AtSign, Check, ChevronsUpDown, Database, History, Plus, Search, Settings2, SquareTerminal, Star, Table2 } from "lucide-react";
import { errorMessage, useT } from "../../i18n";
import { Popover } from "../../ui";
import type { DatabaseLibraryEntry } from "./api";
import type { Catalog } from "./catalog";
import { plainSchema, type TableName } from "./sql";

export function Dot({ ok }: { ok?: boolean | null }) {
  const t = useT();
  return <span className={`db-dot${ok === true ? " is-ok" : ok === false ? " is-bad" : ""}`} title={ok === true ? t("db.statusOk") : ok === false ? t("db.statusFailed") : undefined} />;
}

/** The connection in use and what is in it: saved queries and tables. */
export function Tree({ connections, linked, connection, catalog, saved, current, onConnection, onAdd, onTable, onSql, onNew, onHistory, onSettings, onReference }: {
  connections: DatabaseLibraryEntry[];
  /** Those of the project in view, listed first. */
  linked: string[];
  connection: DatabaseLibraryEntry | null;
  catalog: Catalog | null;
  saved: string[];
  current: TableName | null;
  onConnection(id: string): void;
  onAdd(): void;
  onTable(table: TableName, keep: boolean): void;
  onSql(sql: string): void;
  onNew(): void;
  onHistory(): void;
  onSettings(): void;
  onReference?(table: TableName, at: HTMLElement): void;
}) {
  const t = useT();
  const [choosing, setChoosing] = useState(false);
  const [filter, setFilter] = useState("");
  const [tables, setTables] = useState<TableName[] | null>(null);
  const [more, setMore] = useState(false);
  const [error, setError] = useState("");
  const ticket = useRef(0);
  const load = async (search: string, offset: number) => {
    if (!catalog) return;
    const mine = ++ticket.current;
    try {
      const page = await catalog.page(search, offset);
      if (mine !== ticket.current) return;
      setTables((old) => [...(offset ? (old ?? []) : []), ...page.tables]);
      setMore(page.more);
      setError("");
    } catch (e) {
      if (mine === ticket.current) setError(errorMessage(t, e));
    }
  };
  useEffect(() => {
    setTables(null);
    setError("");
    setFilter("");
    void load("", 0);
    return () => void ticket.current++;
  }, [catalog]);
  const again = useRef(() => {});
  again.current = () => void load(filter.trim(), 0);
  useEffect(() => catalog?.watch(() => again.current()), [catalog]);
  const search = useRef<number>();
  useEffect(() => () => clearTimeout(search.current), []);
  const find = (text: string) => {
    setFilter(text);
    clearTimeout(search.current);
    search.current = window.setTimeout(() => void load(text.trim(), 0), text ? 180 : 0);
  };
  const first = connections.filter((c) => linked.includes(c.id));
  const others = connections.filter((c) => !linked.includes(c.id));
  const row = (c: DatabaseLibraryEntry) => (
    <button key={c.id} className="menu-item" aria-current={c.id === connection?.id} onClick={() => { setChoosing(false); onConnection(c.id); }}>
      <Dot ok={c.ok} />
      <span className="ellipsis">{c.name}</span>
      <span className="meta">{c.target.kind}</span>
      {c.id === connection?.id && <Check size={13} />}
    </button>
  );
  const needle = filter.trim().toLowerCase();
  const queries = saved.filter((sql) => sql.toLowerCase().includes(needle));
  return (
    <nav className="db-tree" aria-label={t("db.connections")}>
      <div className="db-anchor">
        <button className="db-switch page-top" aria-haspopup="menu" aria-expanded={choosing} title={t("db.connections")} onClick={() => setChoosing(!choosing)}>
          {connection ? <Dot ok={connection.ok} /> : <Database size={13} />}
          <span className="ellipsis grow">{connection?.name ?? t("db.connections")}</span>
          <ChevronsUpDown size={13} />
        </button>
        {choosing && (
          <Popover onClose={() => setChoosing(false)}>
            <div className="menu-list">
              {first.map(row)}
              {first.length > 0 && others.length > 0 && <div className="menu-title">{t("db.otherConnections")}</div>}
              {others.map(row)}
            </div>
            <div className="menu-sep" />
            <button className="menu-item" onClick={() => { setChoosing(false); onAdd(); }}>
              <Plus size={13} />
              {t("db.add")}
            </button>
          </Popover>
        )}
      </div>
      <label className="db-find">
        <Search size={12} strokeWidth={2} />
        <input value={filter} placeholder={t("db.filterTables")} aria-label={t("db.filterTables")} spellCheck={false} onChange={(e) => find(e.target.value)} />
      </label>
      <div className="db-list">
        {queries.length > 0 && <div className="db-cap">{t("db.savedQueries")}</div>}
        {queries.map((sql) => (
          <div key={sql} className="db-item">
            <button title={sql} onClick={() => onSql(sql)}>
              <Star size={13} strokeWidth={1.75} />
              <span className="ellipsis">{sql.replace(/\s+/g, " ")}</span>
            </button>
          </div>
        ))}
        {connection && <div className="db-cap">{t("db.tables")}</div>}
        {error && <p role="alert" className="db-hint is-bad">{error}</p>}
        {connection && !tables && !error && <small className="db-hint">{t("common.pleaseWait")}</small>}
        {tables?.map((table) => {
          const on = current?.table === table.table && current.schema === table.schema;
          return (
            <div key={JSON.stringify([table.schema, table.table])} className={`db-item is-table${on ? " is-on" : ""}`}>
              <button title={table.table} aria-current={on} onClick={() => onTable(table, false)} onDoubleClick={() => onTable(table, true)}>
                <Table2 size={13} strokeWidth={1.75} />
                <span className="ellipsis">
                  {!plainSchema(table.schema, connection?.target) && <span className="dim">{table.schema}.</span>}
                  {table.table}
                </span>
              </button>
              {onReference && (
                <button className="icon-btn" title={t("context.add")} aria-label={t("context.add")} onClick={(e) => onReference(table, e.currentTarget)}>
                  <AtSign size={12} />
                </button>
              )}
            </div>
          );
        })}
        {more && <button className="link-btn db-more" onClick={() => void load(filter.trim(), tables?.length ?? 0)}>{t("common.more")}</button>}
      </div>
      <footer className="db-foot">
        <button className="icon-btn" disabled={!connection} title={t("db.newQuery")} aria-label={t("db.newQuery")} onClick={onNew}><SquareTerminal size={14} strokeWidth={1.75} /></button>
        <button className="icon-btn" disabled={!connection} title={t("db.history")} aria-label={t("db.history")} onClick={onHistory}><History size={14} strokeWidth={1.75} /></button>
        <span className="grow" />
        <button className="icon-btn" disabled={!connection} title={t("db.settings")} aria-label={t("db.settings")} onClick={onSettings}><Settings2 size={14} strokeWidth={1.75} /></button>
      </footer>
    </nav>
  );
}
