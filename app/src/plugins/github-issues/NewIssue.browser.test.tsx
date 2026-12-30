import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { PanelContext } from "../../ui";
import { IssueMenu } from "./IssueMenu";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("does not attach a newly created issue after leaving its form", async () => {
  let finish!: () => void;
  const pending = new Promise((resolve) => { finish = () => resolve({ number: 12 }); });
  const run = vi.fn(async (name: string) => name === "create" ? pending : []);
  const pick = vi.fn();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(
      <IssueMenu ctx={{ run } as unknown as PanelContext} repo="/shop" onPick={pick} onReview={vi.fn()} onClose={vi.fn()} />,
    ));
    const create = async () => {
      await act(async () => host.querySelector<HTMLButtonElement>(".menu-list > button:last-child")!.click());
      const input = host.querySelector<HTMLInputElement>(".issue-new input")!;
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "A request");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => host.querySelector<HTMLButtonElement>(".issue-new .primary")!.click());
    };
    await create();
    expect(run).toHaveBeenCalledWith("create", ["/shop", "A request", "", ""]);
    await act(async () => host.querySelector<HTMLButtonElement>(".issue-new .btn:not(.primary)")!.click());
    expect(host.querySelector(".issue-new")).toBeNull();
    await act(async () => finish());
    expect(pick).not.toHaveBeenCalled();
    await create();
    expect(pick).toHaveBeenCalledTimes(1);
    expect(pick).toHaveBeenCalledWith("12");
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
