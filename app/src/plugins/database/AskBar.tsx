import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { ArrowUp, ChevronDown, Database, MessageSquarePlus, SquareTerminal, Sparkles, Table2, X } from "lucide-react";
import { useT } from "../../i18n";
import { composing, kbd } from "../../lib/platform";
import { Popover, type PageAsk, type Reference } from "../../ui";
import { LEVELS } from "./Access";
import type { DatabaseAccess, DatabaseConnection } from "./api";

export interface AskTarget { key: string; label: string; hint?: string; to: PageAsk["to"] }

/** The same draft and pending send follow the form between the empty page and an open tab. */
let draft = { text: "", busy: false };
const listeners = new Set<() => void>();
const subscribe = (notify: () => void) => {
  listeners.add(notify);
  return () => void listeners.delete(notify);
};
function setDraft(text: string, busy = false) {
  draft = { text, busy };
  listeners.forEach((notify) => notify());
}
/** Tests only. */
export const forgetDraft = () => setDraft("");

const TRIES = ["db.try.overview", "db.try.trend", "db.try.odd"] as const;

/** Asks an agent from the page: the question, what goes with it, what the agent may do with the connection, and in
 *  which conversation. One line until it is used; in the middle of the page (`hero`) when nothing is open. */
export function AskBar({ connection, level, onLevel, auto, onAuto, refs, onRefs, targets, target, onTarget, focus, hero, onSend }: {
  connection: DatabaseConnection;
  level: DatabaseAccess;
  onLevel(level: DatabaseAccess): void;
  /** What is in view, sent along unless left out. */
  auto: Reference | null;
  onAuto(): void;
  refs: Reference[];
  onRefs(refs: Reference[]): void;
  targets: AskTarget[];
  target: AskTarget;
  onTarget(key: string): void;
  /** Counts the times the keyboard was sent here. */
  focus: number;
  hero: boolean;
  onSend(text: string): Promise<boolean>;
}) {
  const t = useT();
  const { text, busy } = useSyncExternalStore(subscribe, () => draft);
  const [inside, setInside] = useState(false);
  const [menu, setMenu] = useState<"level" | "target" | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const focused = useRef(focus);
  useEffect(() => {
    if (focused.current === focus) return;
    focused.current = focus;
    input.current?.focus();
  }, [focus]);
  useLayoutEffect(() => {
    const el = input.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 132)}px`;
  }, [text, hero]);
  const send = async () => {
    const said = text.trim();
    if (!said || draft.busy) return;
    setDraft(text, true);
    let sent = false;
    try {
      sent = await onSend(said);
    } finally {
      setDraft(sent ? "" : text);
    }
  };
  const open = hero || inside || !!menu || !!text || refs.length > 0;
  const chip = (ref: Reference, remove: () => void) => (
    <span className="db-chip" key={ref.id ?? ref.label} title={ref.label}>
      {ref.kind === "table" || ref.kind === "result" ? <Table2 size={12} /> : <SquareTerminal size={12} />}
      <span className="ellipsis">{ref.label}</span>
      <button type="button" title={t("context.remove", { name: ref.label })} aria-label={t("context.remove", { name: ref.label })} onClick={remove}><X size={11} /></button>
    </span>
  );
  const levelName = t(LEVELS.find(([v]) => v === level)![1]);
  const form = (
    <form
      className={open ? "is-open" : ""}
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
      onFocus={() => setInside(true)}
      onBlur={(e) => !e.currentTarget.contains(e.relatedTarget) && setInside(false)}
      // The input keeps the keyboard while its buttons are used, so the row they are in stays.
      onMouseDown={(e) => e.target !== input.current && e.preventDefault()}
      onKeyDown={(e) => {
        if (e.key !== "Escape" || composing(e.nativeEvent) || menu) return;
        e.stopPropagation();
        input.current?.blur();
      }}
    >
      <div className="db-ask-line">
        <Sparkles size={14} strokeWidth={1.75} />
        <textarea
          ref={input}
          rows={1}
          readOnly={busy}
          value={text}
          placeholder={t("db.askPlaceholder")}
          aria-label={t("db.askAgent")}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter" || e.shiftKey || composing(e.nativeEvent)) return;
            e.preventDefault();
            void send();
          }}
        />
        {!open && <kbd>{kbd("⌘L")}</kbd>}
        <button className="db-send" title={t("chat.send")} aria-label={t("chat.send")} disabled={busy || !text.trim()}><ArrowUp size={15} strokeWidth={2} /></button>
      </div>
      {open && (
        <div className="db-ask-more">
          <span className="db-anchor is-up">
            <button type="button" className="db-chip is-button" title={t("db.askAccess")} aria-haspopup="menu" aria-expanded={menu === "level"} onClick={() => setMenu(menu === "level" ? null : "level")}>
              <Database size={12} />
              <span className="ellipsis">{connection.name}</span>
              <span className={level === "read" ? "dim" : "db-pending"}>{levelName}</span>
              <ChevronDown size={11} />
            </button>
            {menu === "level" && (
              <Popover onClose={() => setMenu(null)}>
                <div className="menu-title">{t("db.askAccess")}</div>
                {LEVELS.filter(([value]) => value !== null).map(([value, name, hint]) => (
                  <button type="button" key={name} className={`menu-item db-level${value === level ? " is-on" : ""}`} role="menuitemradio" aria-checked={value === level} onClick={() => { setMenu(null); onLevel(value); }}>
                    <span>{t(name)}<small>{t(hint)}</small></span>
                  </button>
                ))}
              </Popover>
            )}
          </span>
          {auto && chip(auto, onAuto)}
          {refs.map((ref) => chip(ref, () => onRefs(refs.filter((r) => r !== ref))))}
          <span className="db-anchor is-up is-end">
            <button type="button" className="db-chip is-button is-quiet" title={target.hint ?? target.label} aria-haspopup="menu" aria-expanded={menu === "target"} onClick={() => setMenu(menu === "target" ? null : "target")}>
              <MessageSquarePlus size={12} />
              <span className="ellipsis">{target.label}</span>
              <ChevronDown size={11} />
            </button>
            {menu === "target" && (
              <Popover onClose={() => setMenu(null)}>
                <div className="menu-list">
                  {targets.map((x) => (
                    <button type="button" key={x.key} className={`menu-item${x.hint ? " db-level" : ""}${x.key === target.key ? " is-on" : ""}`} role="menuitemradio" aria-checked={x.key === target.key} onClick={() => { setMenu(null); onTarget(x.key); }}>
                      <span className="ellipsis">{x.label}{x.hint && <small>{x.hint}</small>}</span>
                    </button>
                  ))}
                </div>
              </Popover>
            )}
          </span>
        </div>
      )}
    </form>
  );
  if (!hero) return <div className="db-ask">{form}</div>;
  return (
    <div className="db-hero">
      <div>
        <h2>{t("db.askAbout", { name: connection.name })}</h2>
        {form}
        <div className="db-tries">
          {TRIES.map((key) => (
            <button key={key} disabled={busy} onClick={() => { setDraft(t(key)); input.current?.focus(); }}>
              <Sparkles size={13} strokeWidth={1.75} />
              {t(key)}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
