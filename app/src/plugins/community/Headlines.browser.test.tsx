import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { CommunityApi, Headline } from "./api";
import { Headlines } from "./Headlines";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("does not overwrite the current headlines with an earlier tab's late reply", async () => {
  const story = (title: string): Headline => ({ id: title, title, source: null, url: "https://example.org" });
  let finish!: (items: Headline[]) => void;
  const first = new Promise<Headline[]>((resolve) => { finish = resolve; });
  const headlines = vi.fn().mockReturnValueOnce(first).mockRejectedValueOnce(new Error("offline")).mockResolvedValue([story("Current")]);
  const api = { headlines } as unknown as CommunityApi;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const show = (key: number) => act(async () => root.render(<Headlines key={key} api={api} />));
  try {
    await show(1);
    await show(2);
    await act(async () => host.querySelector<HTMLButtonElement>(".community-empty button")!.click());
    expect(host.textContent).toContain("Current");
    await act(async () => finish([story("Old")]));
    await show(3);
    expect(headlines).toHaveBeenCalledTimes(3);
    expect(host.textContent).toContain("Current");
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
