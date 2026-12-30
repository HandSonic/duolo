import { expect, it } from "vitest";
import { addBlocks, analysisId, changeBlocks, forget, kept, type AnalysisDoc, type Block } from "./docs";

const block = (id: string, at = 1): Block => ({ id, connection: "a", version: "v", title: id, at, report: { id, time: 1, sql: "SELECT 1", result: { columns: [], rows: [], affected: null, truncated: false, elapsedMs: 1 }, reusable: true } });
const page = (state: typeof kept) => state.docs.find((d) => d.id === analysisId(7)) as AnalysisDoc;

it("keeps what was taken out of the analysis out, until it is asked for", () => {
  forget();
  const both = addBlocks(kept, 7, [block("a"), block("b", 2)]);
  const one = changeBlocks(both, 7, (now) => now.filter((b) => b.id !== "a"));
  expect(page(one)).toMatchObject({ blocks: [{ id: "b" }], gone: ["a"] });
  expect(page(addBlocks(one, 7, [], "a")).gone).toEqual([]);
});

it("doesn't fetch again what a full page gave up", () => {
  forget();
  const full = addBlocks(kept, 7, Array.from({ length: 42 }, (_, i) => block(`${i}`, i)));
  expect(page(full).blocks).toHaveLength(40);
  expect(page(full).gone).toEqual(["0", "1"]);
});

it("restores an older result requested on a full analysis page", () => {
  forget();
  const mine = Array.from({ length: 40 }, (_, i) => ({ ...block(`mine:${i}`, i + 1), mine: true }));
  const full = addBlocks(kept, 7, [block("a", 0), ...mine]);
  expect(page(full).gone).toEqual(["a"]);
  const requested = addBlocks(full, 7, [], "a");
  const restored = addBlocks(requested, 7, [block("a", 0)]);
  expect(page(restored).blocks).toEqual([block("a", 0), ...mine.slice(1)]);
  expect(page(restored).gone).toEqual(["mine:0"]);
  expect(page(addBlocks(restored, 7, [block("b", 41)])).gone).toEqual(["mine:0", "a"]);
});
