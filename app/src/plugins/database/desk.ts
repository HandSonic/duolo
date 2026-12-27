// What the page and the task's chat tell each other: both are drawn by this plugin, in different parts of the window.
import { useSyncExternalStore } from "react";

export type Place = { kind: "result" | "offer"; id: string } | { kind: "preview" };
interface Desk {
  /** The task the page stands beside, open; null when it is folded away, covers the task or isn't there. */
  beside: number | null;
  /** The tasks whose chats show what waits for the user, so the page needn't: several can be side by side. */
  chats: number[];
  /** The result pointed at in one of them: marked in the other. */
  hot: string | null;
  /** What the user asked to see on the page, until the page shows it. */
  wanted: { task: number; place: Place } | null;
  /** By task, the request the user agreed to that didn't work out: kept until dismissed, as the request itself is gone
   *  by then. */
  failed: Record<number, Failure | null>;
}
export interface Failure { task: number; request: string; name: string; sql: string; error: string }
let desk: Desk = { beside: null, chats: [], hot: null, wanted: null, failed: {} };
const listeners = new Set<() => void>();
export const deskNow = () => desk;
export function tell(patch: Partial<Desk>) {
  desk = { ...desk, ...patch };
  listeners.forEach((listener) => listener());
}
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
export const useDesk = () => useSyncExternalStore(subscribe, deskNow);
/** Only this: unlike the rest it doesn't change while the pointer moves. */
export const useFailure = (task: number | null) => useSyncExternalStore(subscribe, () => (task === null ? null : (desk.failed[task] ?? null)));
export const tellFailure = (task: number, failure: Failure | null) => tell({ failed: { ...desk.failed, [task]: failure } });

/** What tasks may do, or what waits for the user, changed here: every part of the window reads it again. */
export const announce = () => window.dispatchEvent(new CustomEvent("duolo:connections-changed"));

let fading = 0;
/** Marks a result for a moment, once it was gone to. */
export function flash(id: string) {
  clearTimeout(fading);
  tell({ hot: id });
  fading = window.setTimeout(() => desk.hot === id && tell({ hot: null }), 1600);
}
/** Scrolls the chat to a result; false when the chat doesn't show it. */
export function showInChat(id: string): boolean {
  const card = document.querySelector(`[data-db-card="${CSS.escape(id)}"]`);
  card?.scrollIntoView({ block: "center", behavior: "smooth" });
  if (card) flash(id);
  return !!card;
}
