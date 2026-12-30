import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { api } from "../lib/api";
import { ProjectSetupDialog } from "./ProjectSetupDialog";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => { vi.restoreAllMocks(); });

it("saves once on repeated Enter and never closes a reopened setup dialog", async () => {
  vi.spyOn(api, "setupPreview").mockResolvedValue({ includeFile: false, files: [] });
  let finish!: () => void;
  const save = vi.spyOn(api, "setProjectSetup").mockReturnValue(new Promise((done) => { finish = done; }));
  const done = vi.fn();
  const onError = vi.fn();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const project = { id: "app", name: "App", setup: "pnpm install" };
  try {
    const show = () => act(async () => root.render(<ProjectSetupDialog project={project} onDone={done} onError={onError} />));
    await show();
    const input = host.querySelector("input")!;
    const enter = () => act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    enter();
    enter();
    expect(save).toHaveBeenCalledOnce();
    expect(save).toHaveBeenCalledWith("app", project.setup);
    expect(input.readOnly).toBe(true);
    act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    expect(done).toHaveBeenCalledOnce();
    act(() => root.render(null));
    await show();
    await act(async () => finish());
    expect(done).toHaveBeenCalledOnce();

    // A failure should unlock the current form and allow a retry.
    save.mockRejectedValueOnce(new Error("save failed"));
    const submit = () => act(async () => host.querySelector<HTMLButtonElement>(".primary")!.click());
    await submit();
    expect(onError).toHaveBeenCalledOnce();
    expect(host.querySelector("input")!.readOnly).toBe(false);
    await submit();
    expect(done).toHaveBeenCalledTimes(2);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
