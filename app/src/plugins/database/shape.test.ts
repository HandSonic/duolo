import { expect, it } from "vitest";
import { diffLines } from "./diff";
import { shapeOf } from "./shape";

const result = (columns: string[], rows: (string | null)[][]) => ({ columns, rows, affected: null, truncated: false, elapsedMs: 1 });

it("draws dates as a line, a few names as bars, many as columns, and leaves records a table", () => {
  const days = ["2026-01-01", "2026-01-02", "2026-01-03"];
  expect(shapeOf(result(["day", "n"], days.map((d, i) => [d, String(i)])))).toEqual({ form: "line", measure: 1, names: days, values: [0, 1, 2] });
  expect(shapeOf(result(["day", "n"], days.map((d, i) => [d, String(i)]).reverse())), "newest first in the rows, still to the right in time").toEqual({ form: "line", measure: 1, names: days, values: [0, 1, 2] });
  expect(shapeOf(result(["name", "n"], [["a", "3"], ["b", "1"]]))?.form).toBe("bars");
  expect(shapeOf(result(["name", "n"], Array.from({ length: 30 }, (_, i) => [`x${i}`, "2"])))?.form).toBe("columns");
  expect(shapeOf(result(["name", "n"], Array.from({ length: 61 }, (_, i) => [`x${i}`, "2"])))).toBeNull();
  expect(shapeOf(result(["name", "n"], [["a", "3"]]))).toBeNull();
  const records = result(["name", "state", "total"], [["a", "new", "3"], ["b", "old", "1"]]);
  expect(shapeOf(records)).toBeNull();
  expect(shapeOf(records, "TOTAL"), "asked for by the agent").toEqual({ form: "bars", measure: 2, names: ["a", "b"], values: [3, 1] });
  expect(shapeOf(result(["day", "region", "n"], days.flatMap((d) => [[d, "eu", "1"], [d, "us", "9"]])), "n"), "two rows a day").toBeNull();
  expect(shapeOf(records, "state"), "not a number").toBeNull();
});

it("tells the lines of a query that changed", () => {
  const lines = (a: string, b: string) => diffLines(a, b).map((l) => ({ same: " ", added: "+", removed: "-" })[l.state] + l.text);
  expect(lines("SELECT 1\nFROM a\nLIMIT 5", "SELECT 1\nFROM b\nWHERE x\nLIMIT 5\n")).toEqual([" SELECT 1", "-FROM a", "+FROM b", "+WHERE x", " LIMIT 5"]);
  expect(lines("", "SELECT 1")).toEqual(["+SELECT 1"]);
  expect(lines("a\nb", "a\nb")).toEqual([" a", " b"]);
});

it("plots the requested column even when another measure differs only in case", () => {
  const rows = [["a", "1", "10"], ["b", "2", "20"]];
  const data = result(["name", "sales", "Sales"], rows);
  expect(shapeOf(data, "Sales")?.values).toEqual([10, 20]);
  expect(shapeOf(data, "SALES")).toBeNull();
  expect(shapeOf(data, "missing")).toBeNull();
  expect(shapeOf(data)?.values).toEqual([1, 2]);
  expect(shapeOf(result(["name", "sales", "sales"], rows), "sales")).toBeNull();
  expect(shapeOf(result(["name", "sales", "Sales"], [["a", "1", null], ["b", "2", "20"]]), "Sales")).toBeNull();
});
