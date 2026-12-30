import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { ResultBlock } from "./ResultBlock";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it.each([3, 4])("clears the hovered point when the same block refreshes to %i rows", async (count) => {
  const box = document.body.appendChild(document.createElement("div"));
  const root = createRoot(box);
  const result = (n: number, start: number) => ({
    columns: ["day", "sales"], rows: Array.from({ length: n }, (_, i) => [`2026-01-0${i + 1}`, String(i + start)]),
    elapsedMs: 1, affected: null, truncated: false,
  });
  const render = (data: ReturnType<typeof result>, hot = false) => act(async () => {
    root.render(<ResultBlock id="sales" title="Sales" source="shop" most={8} hot={hot} tools={null} place="page"
      report={{ id: "sales", time: 1, reusable: true, sql: "SELECT day, sales FROM shop", result: data }} />);
  });
  try {
    const first = result(4, 1);
    await render(first);
    const svg = box.querySelector(".db-figure svg")!;
    await act(async () => {
      svg.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: svg.getBoundingClientRect().right }));
    });
    expect(box.querySelector(".db-tip")?.textContent).toContain("2026-01-04");
    await render(first, true);
    expect(box.querySelector(".db-tip b")?.textContent).toBe("4");
    await render(result(count, 10));
    expect(box.querySelector(".db-tip")).toBeNull();
    expect(box.querySelector(".db-figure circle")).toBeNull();
  } finally {
    await act(async () => root.unmount());
    box.remove();
  }
});
