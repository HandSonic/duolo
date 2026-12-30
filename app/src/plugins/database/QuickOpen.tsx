import { useEffect, useRef, useState } from "react";
import { Database, History, Plus, SquareTerminal, Star, Table2 } from "lucide-react";
import { useT } from "../../i18n";
import { composing } from "../../lib/platform";
import type { DatabaseLibraryEntry } from "./api";
import type { Catalog } from "./catalog";
import { plainSchema, type TableName } from "./sql";

interface Item { id: string; label: string; meta?: string; Icon: typeof Table2; run(): void }

/** Goes to a table, a saved query or another connection by name (⌘P). */
export function QuickOpen({ connections, connection, catalog, saved, onClose, onTable, onSql, onNew, onHistory, onConnection, onAdd }: {
  connections: DatabaseLibraryEntry[];
  connection: DatabaseLibraryEntry | null;
  catalog: Catalog | null;
  saved: string[];
  onClose(): void;
  onTable(table: TableName): void;
  onSql(sql: string): void;
  onNew(): void;
  onHistory(): void;
  onConnection(id: string): void;
  onAdd(): void;
}) {
  const t = useT();
  const [term, setTerm] = useState("");
  const [tables, setTables] = useState<TableName[]>([]);
  const [at, setAt] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!catalog) return;
    let live = true;
    const timer = window.setTimeout(() => {
      catalog.tables(term.trim()).then((found) => live && setTables(found), () => live && setTables([]));
    }, term ? 120 : 0);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [catalog, term]);
  const needle = term.trim().toLowerCase();
  const has = (text: string) => text.toLowerCase().includes(needle);
  const starts = (table: TableName) => Number(!table.table.toLowerCase().startsWith(needle));
  const items: Item[] = [
    ...[...tables].filter((x) => has(x.table)).sort((a, b) => starts(a) - starts(b)).slice(0, 40)
      .map((x): Item => ({ id: JSON.stringify(x), label: x.table, meta: plainSchema(x.schema, connection?.target) ? connection?.name : x.schema, Icon: Table2, run: () => onTable(x) })),
    ...saved.filter(has).map((sql): Item => ({ id: `q:${sql}`, label: sql.replace(/\s+/g, " "), meta: t("db.savedQueries"), Icon: Star, run: () => onSql(sql) })),
    ...connections.filter((c) => c.id !== connection?.id && has(c.name)).map((c): Item => ({ id: `c:${c.id}`, label: c.name, meta: c.target.kind, Icon: Database, run: () => onConnection(c.id) })),
    ...(connection
      ? [
          { id: "new", label: t("db.newQuery"), Icon: SquareTerminal, run: onNew },
          { id: "history", label: t("db.history"), Icon: History, run: onHistory },
        ].filter((i) => has(i.label))
      : []),
    ...(has(t("db.add")) ? [{ id: "add", label: t("db.add"), Icon: Plus, run: onAdd }] : []),
  ];
  const on = Math.min(at, items.length - 1);
  useEffect(() => {
    list.current?.children[on]?.scrollIntoView({ block: "nearest" });
  }, [on]);
  const pick = (item?: Item) => {
    if (!item) return;
    onClose();
    item.run();
  };
  return (
    <div className="db-quick-back" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div
        className="menu db-quick"
        role="dialog"
        aria-label={t("db.quickOpen")}
        onKeyDown={(e) => {
          if (composing(e.nativeEvent)) return;
          if (e.key === "Escape") onClose();
          else if (e.key === "ArrowDown") setAt(items.length ? Math.min(items.length - 1, on + 1) : 0);
          else if (e.key === "ArrowUp") setAt(Math.max(0, on - 1));
          else if (e.key === "Enter") pick(items[on]);
          else return;
          e.preventDefault();
          e.stopPropagation();
        }}
      >
        <input autoFocus value={term} placeholder={t("db.quickOpen")} aria-label={t("db.quickOpen")} spellCheck={false} onChange={(e) => { setTerm(e.target.value); setAt(0); }} />
        <div className="menu-list" role="listbox" ref={list}>
          {items.map((item, i) => (
            <button key={item.id} role="option" aria-selected={i === on} tabIndex={-1} className={`menu-item${i === on ? " is-on" : ""}`} onMouseMove={() => i !== on && setAt(i)} onClick={() => pick(item)}>
              <item.Icon size={13} strokeWidth={1.75} />
              <span className="ellipsis">{item.label}</span>
              {item.meta && <span className="meta">{item.meta}</span>}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
