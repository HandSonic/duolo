import { userEvent } from "@vitest/browser/context";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Clock } from "lucide-react";
import { afterEach, expect, it, vi } from "vitest";

import "../styles.css";
import { SideTools, type SideTool } from "./SideTools";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  document.body.innerHTML = "";
});

const settle = () =>
  act(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });

it("shows every icon that fits, puts the rest under More, and takes them back when there is room", async () => {
  const run = vi.fn();
  const tools: SideTool[] = Array.from({ length: 8 }, (_, n) => ({
    id: `t${n}`,
    title: `Tool ${n}`,
    icon: Clock,
    on: n === 7,
    run: () => run(n),
  }));
  const host = document.body.appendChild(document.createElement("div"));
  host.style.cssText = "display: flex; width: 208px;";
  root = createRoot(host);
  await act(async () => root!.render(<SideTools tools={tools} />));
  await settle();
  const buttons = () => [...host.querySelectorAll<HTMLButtonElement>("button")];
  expect(buttons().map((b) => b.title)).toEqual(tools.map((tool) => tool.title));
  expect(buttons()[7].getAttribute("aria-pressed")).toBe("true");

  host.style.width = "130px";
  await settle();
  expect(buttons().map((b) => b.title)).toEqual(["Tool 0", "Tool 1", "Tool 2", "Tool 3", "More"]);
  const row = host.firstElementChild!;
  expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth);
  // The open one is in there.
  expect(buttons()[4].classList.contains("is-on")).toBe(true);
  await act(async () => buttons()[4].click());
  const items = [...document.querySelectorAll<HTMLButtonElement>(".context-menu [role=menuitem]")];
  expect(items.map((item) => item.textContent)).toEqual(["Tool 4", "Tool 5", "Tool 6", "Tool 7"]);
  await act(async () => items[1].click());
  expect(run.mock.calls).toEqual([[5]]);

  // A second click on More closes its menu. Not in act, which would hold back the render between mousedown and click.
  const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  env.IS_REACT_ACT_ENVIRONMENT = false;
  for (const open of [true, false, true]) {
    await userEvent.click(buttons()[4]);
    await expect.poll(() => document.querySelector(".context-menu") !== null).toBe(open);
  }
  env.IS_REACT_ACT_ENVIRONMENT = true;
  await act(async () => void window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));

  host.style.width = "208px";
  await settle();
  expect(buttons()).toHaveLength(8);
});
