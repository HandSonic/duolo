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
