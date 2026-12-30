import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import { api } from "../lib/api";
import { BotPanel } from "./BotPanel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("reports failed bot replies even when the command resolved", async () => {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const ask = { at: 1, question: "Where?", options: ["Here", "There"] };
  const bot = { plans: [], tasks: [], ask, projects: 0, onOpenTask: vi.fn() };
  const onError = vi.fn();
  const execute = vi.spyOn(api, "execute").mockResolvedValue({ ok: true });
  try {
    execute.mockResolvedValueOnce({ ok: false, error: "taskNotFound" }).mockRejectedValueOnce("Offline");
    await act(async () => root.render(<BotPanel bot={bot} botTask={7} chat tab="pending" onError={onError} />));
    const reply = container.querySelector<HTMLButtonElement>(".bot-choice-option")!;
    await act(async () => reply.click());
    expect(onError).toHaveBeenCalledWith({ code: "taskNotFound" });
    await act(async () => reply.click());
    expect(onError).toHaveBeenLastCalledWith("Offline");
    await act(async () => reply.click());
    expect(onError).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  }
});
