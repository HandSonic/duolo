import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { PanelContext } from "../../ui";
import { IssueMenu } from "./IssueMenu";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("filters waiting issues locally without refetching a just completed to-do", async () => {
  const list = [
    { kind: "issue", title: "Fix login", number: 1, url: "", reason: "assigned", todo: "a" },
    { kind: "review", title: "Fix logout", number: 2, url: "", reason: "assigned", todo: "b" },
  ];
  const run = vi.fn(async (name: string) => name === "attention" ? list : []);
  const old = localStorage.getItem("duolo.issuesMine");
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    localStorage.setItem("duolo.issuesMine", "todo");
    await act(async () => root.render(
      <IssueMenu ctx={{ run } as unknown as PanelContext} repo="/shop" onPick={vi.fn()} onReview={vi.fn()} onClose={vi.fn()} />,
    ));
    const query = async (value: string) => act(async () => {
      const input = host.querySelector("input")!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => host.querySelector<HTMLButtonElement>(".menu-item-row .icon-btn")!.click());
    expect(run).toHaveBeenCalledWith("done", ["/shop", "a"]);
    expect(host.textContent).not.toContain("Fix login");
    await query("fix");
    expect(host.textContent).not.toContain("Fix login");
    expect(host.textContent).toContain("Fix logout");
    await query("unmatched");
    expect(host.querySelector(".menu-item-row")).toBeNull();
    expect(host.querySelector(".menu-empty")?.textContent).toBeTruthy();
    await query("");
    expect(host.textContent).toContain("Fix logout");
    expect(run).toHaveBeenCalledTimes(2);
  } finally {
    act(() => root.unmount());
    host.remove();
    if (old === null) localStorage.removeItem("duolo.issuesMine");
    else localStorage.setItem("duolo.issuesMine", old);
  }
});
