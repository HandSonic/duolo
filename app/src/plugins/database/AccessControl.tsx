import { useState } from "react";
import { Database } from "lucide-react";
import { errorMessage, useT } from "../../i18n";
import { Popover } from "../../ui";
import { LEVELS } from "./Access";
import type { DatabaseAccess, DatabaseConnection } from "./api";

/** In the chat's input: the connections this conversation may use, and how far. */
export function AccessControl({ entries, onGrant, onManage }: { entries: [DatabaseConnection, DatabaseAccess][]; onGrant(id: string, level: DatabaseAccess): Promise<void>; onManage(): void }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState("");
  const grant = (id: string, level: DatabaseAccess) => {
    setError("");
    onGrant(id, level).catch((e) => setError(errorMessage(t, e)));
  };
  const used = entries.filter(([, access]) => access !== null);
  const name = (level: DatabaseAccess) => t(LEVELS.find(([v]) => v === level)![1]);
  const label = used.length === 1 ? `${used[0][0].name} · ${name(used[0][1])}` : used.length ? t("db.usedCount", { count: used.length }) : t("db.noAccess");
  return (
    <span className="db-anchor is-up db-control">
      <button type="button" className={`db-pill${used.some(([, a]) => a !== "read") ? " is-write" : ""}`} title={`${t("db.askAccess")} · ${label}`} aria-label={`${t("db.askAccess")} · ${label}`} aria-haspopup="menu" aria-expanded={open} onClick={() => { setError(""); setOpen(!open); }}>
        <Database size={13} strokeWidth={1.75} />
        <span className="ellipsis">{label}</span>
      </button>
      {open && (
        <Popover onClose={() => setOpen(false)}>
          <div className="menu-title">{t("db.askAccess")}</div>
          <div className="menu-list">
            {entries.map(([c, access]) => (
              <label key={c.id} className="db-control-row">
                <span className="ellipsis grow">{c.name}</span>
                <select className="db-select" aria-label={`${c.name} · ${t("db.askAccess")}`} value={access ?? ""} onChange={(e) => grant(c.id, (e.target.value || null) as DatabaseAccess)}>
                  {LEVELS.map(([value, key]) => <option key={key} value={value ?? ""}>{t(key)}</option>)}
                </select>
              </label>
            ))}
          </div>
          {error && <p role="alert" className="db-error">{error}</p>}
          <div className="menu-sep" />
          <button type="button" className="menu-item" onClick={() => { setOpen(false); onManage(); }}>{t("db.showOnPage")}</button>
        </Popover>
      )}
    </span>
  );
}
