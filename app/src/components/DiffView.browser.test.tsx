import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { FileChange, FileDiff, LineComment } from "../lib/api";
import { isMac } from "../lib/platform";
import { DiffView } from "./DiffView";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const file: FileChange = { path: "schema.sql", oldPath: null, kind: "modified", insertions: 1, deletions: 0, binary: false };
const diff = (...lines: string[]): FileDiff => ({
  binary: false, tooLarge: false, truncated: false,
  hunks: [{ section: "", oldStart: 0, newStart: 1, lines: lines.map((text, i) => ({ kind: "added", old: null, new: i + 1, text })) }],
});
const add = vi.fn<(comment: LineComment) => void>();
let root: Root;
let host: HTMLElement;
beforeEach(() => {
  add.mockClear();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const render = (next: FileDiff | null) => act(() => root.render(
  <DiffView file={file} diff={next} comments={[]} onAdd={add} onRemove={vi.fn()} />,
));
const pick = (i: number, shiftKey = false) => act(() => {
  host.querySelectorAll<HTMLElement>(".diff-num.is-new")[i].dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey }));
});
const field = () => host.querySelector<HTMLTextAreaElement>(".diff-compose textarea")!;
const submit = () => host.querySelector<HTMLButtonElement>(".diff-compose .primary")!;
const type = () => act(() => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field(), "Check this");
  field().dispatchEvent(new Event("input", { bubbles: true }));
});

it("moves a pending range comment with the selected lines across a refresh", () => {
  render(diff("one", "two"));
  pick(1);
  pick(0, true);
  type();
  render(null);
  render(diff("new", "one", "two"));
  expect(field().value).toBe("Check this");
  act(() => submit().click());
  expect(add).toHaveBeenCalledWith({ path: file.path, start: 2, end: 3, old: false, code: "+one\n+two", body: "Check this" });
});

it.each([["replaced"], ["one", "one"]])("keeps the draft but requires a new pick for changed or ambiguous lines (%s)", (...lines) => {
  render(diff("one"));
  pick(0);
  type();
  render(diff(...lines));
  expect(field().value).toBe("Check this");
  expect(submit().disabled).toBe(true);
  act(() => {
    field().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, metaKey: isMac, ctrlKey: !isMac }));
  });
  expect(add).not.toHaveBeenCalled();
  pick(0);
  act(() => submit().click());
  expect(add).toHaveBeenCalledWith(expect.objectContaining({ start: 1, end: 1, code: "+" + lines[0], body: "Check this" }));
});

it.each(["section", "old line", "insertion point", "hunk start"])("rejects the same code at a different %s", (change) => {
  const patch = (updated: boolean): FileDiff => {
    const oldStart = updated && change === "hunk start" ? 90 : 10;
    const context = { kind: "context" as const, old: oldStart, new: 10, text: "validate();" };
    const extra = { ...context, old: 11, new: 11, text: "prepare();" };
    const shift = updated && (change === "insertion point" || change === "old line");
    const lines = change === "hunk start" ? [] : shift ? [context, extra] : [context];
    const target = { kind: "added" as const, old: null, new: 10 + lines.length, text: "return null;" };
    const line = change === "old line" ? { ...target, kind: "deleted" as const, old: 10 + lines.length, new: null } : target;
    const section = change === "section" && updated ? "beta" : "alpha";
    return { ...diff(), hunks: [{ section, oldStart, newStart: 10, lines: [...lines, line] }] };
  };
  render(patch(false));
  pick(change === "hunk start" ? 0 : 1);
  type();
  render(patch(true));
  expect(field().value).toBe("Check this");
  expect(submit().disabled).toBe(true);
});
