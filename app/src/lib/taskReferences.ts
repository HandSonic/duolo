// References to put in a task's composer, from outside its page (a plugin's page beside it). They wait until the
// task is open and the plugin has published its resources there: before that a reference counts as expired.
import type { Reference } from "../ui";

const EVENT = "duolo:task-reference";
const waiting = new Map<number, Reference[]>();

export function referTo(task: number, ref: Reference) {
  waiting.set(task, [...(waiting.get(task) ?? []), ref]);
  window.dispatchEvent(new CustomEvent(EVENT, { detail: task }));
}

/** Takes the references waiting for `task` that are `ready`; the others go on waiting. */
export function takeReferences(task: number, ready: (ref: Reference) => boolean): Reference[] {
  const refs = waiting.get(task) ?? [];
  const taken = refs.filter(ready);
  const left = refs.filter((ref) => !taken.includes(ref));
  if (left.length) waiting.set(task, left);
  else waiting.delete(task);
  return taken;
}

const FOCUS = "duolo:task-focus";
/** Puts the keyboard in the task's message box, when it is on screen. */
export function focusTask(task: number) {
  window.dispatchEvent(new CustomEvent(FOCUS, { detail: task }));
}
export function onTaskFocus(task: number, handle: () => void): () => void {
  const listener = (e: Event) => {
    if ((e as CustomEvent<number>).detail === task) handle();
  };
  window.addEventListener(FOCUS, listener);
  return () => window.removeEventListener(FOCUS, listener);
}

export function onReferences(task: number, handle: () => void): () => void {
  const listener = (e: Event) => {
    if ((e as CustomEvent<number>).detail === task) handle();
  };
  window.addEventListener(EVENT, listener);
  return () => window.removeEventListener(EVENT, listener);
}
