import { afterEach, expect, it } from "vitest";

import { loadLayout, sizesFor } from "./layout";

afterEach(() => localStorage.removeItem("duolo.layout"));

it.each([
  { rows: [0.6, 0.4], cols: [[0.3, 0.7]] },
  { rows: [0.6, 0.4], cols: [[0.3, 0.7], null] },
  { rows: [0.6, 0.4], cols: [[1], [1]] },
  { rows: [0, 1], cols: [[0.3, 0.7], [1]] },
  { rows: [0.6, 0.4], cols: [[-1, 2], [1]] },
  { rows: [0.6, 0.4], cols: [[1, 1], [1]] },
])("discards invalid pane sizes despite a matching key: %j", (sizes) => {
  localStorage.setItem("duolo.layout", JSON.stringify({ task: 2, grid: [3, 2, 1], sizes: { key: "2-1", ...sizes } }));
  const layout = loadLayout();
  expect(layout.grid).toEqual([3, 2, 1]);
  expect(sizesFor([2, 1], layout.sizes)).toEqual({ key: "2-1", rows: [0.5, 0.5], cols: [[0.5, 0.5], [1]] });
});

it("restores each task only once before applying the pane limit", () => {
  localStorage.setItem("duolo.layout", JSON.stringify({ grid: [1, 2, 1, 3, 4, 5, 6, 7] }));
  expect(loadLayout().grid).toEqual([1, 2, 3, 4, 5, 6]);
});

it("keeps legitimate fractional sizes and legacy two-pane layouts", () => {
  const sizes = { key: "3", rows: [1], cols: [[0.15, 0.7, 0.15]] };
  localStorage.setItem("duolo.layout", JSON.stringify({ sizes }));
  expect(sizesFor([3], loadLayout().sizes)).toEqual(sizes);
  localStorage.setItem("duolo.layout", JSON.stringify({ task: 3, beside: { task: 1, left: true }, ratio: 0.25 }));
  expect(loadLayout()).toMatchObject({ grid: [1, 3], sizes: { key: "2", rows: [1], cols: [[0.25, 0.75]] } });
});
