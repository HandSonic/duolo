import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { beginPaneDrag, setDropHandler } from "./paneDrag";

const drop = vi.fn();
const host = document.createElement("div");
const pointer = (type: string, x: number, pointerId = 1, buttons = 1) =>
  new PointerEvent(type, { pointerId, isPrimary: pointerId === 1, buttons, clientX: x, clientY: 50 });

beforeEach(() => {
  drop.mockClear();
  setDropHandler(drop);
  host.style.cssText = "position:fixed; inset:0; display:flex;";
  for (const task of [2, 3]) {
    const pane = document.createElement("div");
    pane.dataset.paneTask = String(task);
    pane.style.cssText = "width:100px; height:100px;";
    host.append(pane);
  }
  document.body.append(host);
  beginPaneDrag(pointer("pointerdown", 5), 1, "First");
  window.dispatchEvent(pointer("pointermove", 50));
});

afterEach(() => {
  window.dispatchEvent(pointer("pointercancel", 0));
  host.remove();
  host.replaceChildren();
  setDropHandler(null);
});

it("drops in the pane and zone at release even without a final move", () => {
  window.dispatchEvent(pointer("pointerup", 190));
  expect(drop).toHaveBeenCalledWith({ task: 1, target: 3, zone: "right" });
});

it("does not drop on the last hovered pane after leaving the grid", () => {
  window.dispatchEvent(pointer("pointerup", 250));
  expect(drop).not.toHaveBeenCalled();
});

it("ignores other pointers until the original one is released", () => {
  beginPaneDrag(pointer("pointerdown", 5, 2), 4, "Other");
  window.dispatchEvent(pointer("pointermove", 190, 2));
  window.dispatchEvent(pointer("pointerup", 190, 2));
  expect(drop).not.toHaveBeenCalled();
  window.dispatchEvent(pointer("pointerup", 50));
  expect(drop).toHaveBeenCalledWith({ task: 1, target: 2, zone: "center" });
});

it.each(["blur", "pointercancel", "lost release"])("clears the drag on %s without committing it", (reason) => {
  expect(document.body.classList.contains("is-dragging-pane")).toBe(true);
  const event = reason === "pointercancel" ? "pointercancel" : "pointermove";
  window.dispatchEvent(reason === "blur" ? new Event("blur") : pointer(event, 50, 1, 0));
  expect(document.body.classList.contains("is-dragging-pane")).toBe(false);
  window.dispatchEvent(pointer("pointerup", 50));
  expect(drop).not.toHaveBeenCalled();
});
