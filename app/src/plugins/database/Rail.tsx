import { PanelRightOpen, X } from "lucide-react";
import type { ReactNode } from "react";
import { useT } from "../../i18n";
import { kbd } from "../../lib/platform";

export interface RailTab { id: string; label: string; icon: ReactNode; on: boolean; count: number }

/** The page folded away: what is open in it, what came meanwhile, and the way back. Nothing here opens by itself. */
export function Rail({ tabs, waiting, onOpen, onClose }: { tabs: RailTab[]; waiting: boolean; onOpen(id?: string): void; onClose(): void }) {
  const t = useT();
  const button = (key: string, label: string, icon: ReactNode, run: () => void, mark?: ReactNode, on = false) => (
    <button key={key} className={`db-rail-tab${on ? " is-on" : ""}`} aria-label={label} onClick={run}>
      {icon}
      {mark}
      <span className="db-rail-tip">{label}</span>
    </button>
  );
  return (
    <nav className="db-rail" aria-label={t("db.title")}>
      {button("open", `${t("db.unfold")} ${kbd("⌘⌥B")}`, <PanelRightOpen size={16} strokeWidth={1.75} />, () => onOpen(), waiting && <b className="is-need" title={t("status.needs_input")}>!</b>)}
      {tabs.length > 0 && <hr />}
      {tabs.map((tab) => button(tab.id, tab.count ? `${tab.label} · ${t("db.newResults", { count: tab.count })}` : tab.label, tab.icon, () => onOpen(tab.id), tab.count > 0 && <b>{tab.count > 9 ? "9+" : tab.count}</b>, tab.on))}
      <span className="grow" />
      {button("close", t("db.closePage"), <X size={15} strokeWidth={1.75} />, onClose)}
    </nav>
  );
}
