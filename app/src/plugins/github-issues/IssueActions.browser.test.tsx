import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import "../../styles.css";
import type { PanelContext } from "../../ui";
import { IssueActions } from "./IssueActions";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const issue = { number: 1, url: "http://localhost:8930/a/shop/-/issues/1", title: "Checkout total is wrong" };

it("comments on, closes and reopens the task's issue, and stays inside its popover", async () => {
  const run = vi.fn().mockResolvedValue(null);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<IssueActions ctx={{ run } as unknown as PanelContext} repo="/w/shop" issue={issue} onOpen={vi.fn()} />));
  await act(async () => host.querySelector<HTMLButtonElement>("[aria-label]")!.click());
  const buttons = () => [...host.querySelectorAll<HTMLButtonElement>(".issue-new button")].map((b) => b.textContent);
  // Open when the task starts: only closing is offered.
  expect(buttons()).toEqual(["Close issue", "Comment"]);
  const button = (text: string) => [...host.querySelectorAll<HTMLButtonElement>(".issue-new button")].find((b) => b.textContent === text)!;
  expect(button("Comment").disabled).toBe(true);

  const box = host.querySelector<HTMLTextAreaElement>(".issue-new textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "-Looked at it");
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => button("Comment").click());
  expect(run).toHaveBeenLastCalledWith("comment", ["/w/shop", issue.url, "-Looked at it"]);
  expect(box.value).toBe("");

  await act(async () => button("Close issue").click());
  expect(run).toHaveBeenLastCalledWith("close", ["/w/shop", issue.url]);
  expect(buttons()).toEqual(["Reopen", "Comment"]);
  await act(async () => button("Reopen").click());
  expect(run).toHaveBeenLastCalledWith("reopen", ["/w/shop", issue.url]);

  // The form fits the popover: nothing sticks out past its right edge.
  const popover = host.querySelector(".dropdown")!.getBoundingClientRect();
  for (const el of host.querySelectorAll(".issue-new textarea, .issue-new button")) {
    expect(el.getBoundingClientRect().right).toBeLessThanOrEqual(popover.right + 0.5);
  }
  act(() => root.unmount());
  host.remove();
});

it("keeps the next comment typed while the previous one is being posted", async () => {
  let finish!: () => void;
  const run = vi.fn().mockReturnValueOnce(new Promise<void>((resolve) => { finish = resolve; }));
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(
      <IssueActions ctx={{ run } as unknown as PanelContext} repo="/shop" issue={issue} onOpen={vi.fn()} />,
    ));
    act(() => host.querySelector<HTMLButtonElement>("[aria-label]")!.click());
    const box = host.querySelector("textarea")!;
    const send = host.querySelector<HTMLButtonElement>(".primary")!;
    const type = (value: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, value);
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    type("First");
    act(() => send.click());
    expect(run).toHaveBeenCalledWith("comment", ["/shop", issue.url, "First"]);
    type("Follow-up");
    await act(async () => finish());
    expect(box.value).toBe("Follow-up");
    await act(async () => send.click());
    expect(run).toHaveBeenLastCalledWith("comment", ["/shop", issue.url, "Follow-up"]);
    expect(box.value).toBe("");
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
