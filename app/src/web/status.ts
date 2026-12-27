/** Where the page's connection stands, for the parts of the UI that show it. */
import type { State } from "./connection";

let state: State = "connecting";
const states = new Set<() => void>();
const problems = new Set<(err: unknown) => void>();

export const webState = () => state;

export function setState(next: State) {
  state = next;
  states.forEach((notify) => notify());
}

export function watchState(notify: () => void) {
  states.add(notify);
  return () => void states.delete(notify);
}

export const showProblem = (err: unknown) => problems.forEach((show) => show(err));

export function onProblem(show: (err: unknown) => void) {
  problems.add(show);
  return () => void problems.delete(show);
}
