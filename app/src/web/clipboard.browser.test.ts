import { afterEach, expect, it, vi } from "vitest";

import { provideClipboard } from "./clipboard";

const own = Object.getOwnPropertyDescriptor(Navigator.prototype, "clipboard")!;
afterEach(() => {
  delete (navigator as { clipboard?: unknown }).clipboard;
  Object.defineProperty(Navigator.prototype, "clipboard", own);
  vi.restoreAllMocks();
});

it("leaves the browser's own clipboard alone", () => {
  const before = navigator.clipboard;
  provideClipboard();
  expect(navigator.clipboard).toBe(before);
});

it("copies on a page without one, and gives the focus back", async () => {
  Object.defineProperty(Navigator.prototype, "clipboard", { configurable: true, value: undefined });
  provideClipboard();
  const input = document.body.appendChild(document.createElement("input"));
  input.focus();
  let copied = "";
  const copy = vi.spyOn(document, "execCommand").mockImplementation(() => {
    copied = (document.activeElement as HTMLTextAreaElement).value;
    return true;
  });
  await navigator.clipboard.writeText("two\nlines");
  expect(copied).toBe("two\nlines");
  expect(document.activeElement).toBe(input);
  expect(document.querySelector("textarea")).toBeNull();
  copy.mockReturnValue(false);
  await expect(navigator.clipboard.writeText("no")).rejects.toThrow();
  input.remove();
});
