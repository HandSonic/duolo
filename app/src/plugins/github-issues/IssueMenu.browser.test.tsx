import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { PanelContext } from "../../ui";
import { IssueMenu, looksLikeIssueLink } from "./IssueMenu";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("recognizes pasted GitHub and GitLab issue links without intercepting ordinary prompts", () => {
  expect(looksLikeIssueLink("https://github.com/acme/shop/issues/8")).toBe(true);
  expect(looksLikeIssueLink("https://gitlab.com/acme/shop/-/issues/8#note_4")).toBe(true);
  expect(looksLikeIssueLink("http://localhost:8929/acme/tools/shop/-/work_items/8")).toBe(true);
  expect(looksLikeIssueLink("#8")).toBe(false);
  expect(looksLikeIssueLink("Fix https://gitlab.com/acme/shop/-/work_items/8")).toBe(false);
});

it("does not pick a previous search result on Enter while a new search is pending", async () => {
  const run = vi.fn()
    .mockResolvedValueOnce([{ number: 1, title: "Old issue", labels: [] }])
    .mockResolvedValueOnce([{ number: 2, title: "New issue", labels: [] }]);
  const pick = vi.fn();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await act(async () => root.render(
      <IssueMenu ctx={{ run } as unknown as PanelContext} repo="/shop" onPick={pick} onReview={vi.fn()} onClose={vi.fn()} />,
    ));
    await act(async () => { await vi.runOnlyPendingTimersAsync(); });
    expect(host.textContent).toContain("Old issue");
    const input = host.querySelector("input")!;
    const enter = () => act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    const type = (value: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    type("New");
    enter();
    expect(pick).not.toHaveBeenCalled();
    expect(host.textContent).not.toContain("Old issue");
    await act(async () => { await vi.runOnlyPendingTimersAsync(); });
    enter();
    expect(pick).toHaveBeenCalledWith("2");
    type("#42");
    enter();
    expect(pick).toHaveBeenLastCalledWith("#42");
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
  }
});
