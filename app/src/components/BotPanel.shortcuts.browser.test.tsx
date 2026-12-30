import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import { api } from "../lib/api";
import { BotPanel } from "./BotPanel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("only answers a pending question from an active, unobstructed pane", async () => {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const ask = { at: 1, question: "Where?", options: ["Here", "There"] };
  const bot = { plans: [], tasks: [], ask, projects: 0, onOpenTask: vi.fn() };
  const onError = vi.fn();
  const execute = vi.spyOn(api, "execute").mockResolvedValue({ ok: true });
  try {
    container.className = "panes is-split";
    await act(async () => root.render(
      <div className="pane"><BotPanel bot={bot} botTask={7} chat tab="pending" onError={onError} /></div>,
    ));
    const press = async (options: KeyboardEventInit = {}) =>
      act(async () => void window.dispatchEvent(new KeyboardEvent("keydown", { key: "1", ...options })));
    await press();
    container.querySelector(".pane")!.classList.add("is-active");
    const modal = container.appendChild(document.createElement("div"));
    modal.setAttribute("aria-modal", "true");
    await press();
    modal.remove();
    await press({ repeat: true });
    await press({ isComposing: true });
    expect(execute).not.toHaveBeenCalled();
    container.insertAdjacentHTML("beforeend", '<div class="pane"><div class="ctx-menu"></div></div>');
    await press();
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith({ type: "send_message", task: 7, text: "Here" });
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  }
});
