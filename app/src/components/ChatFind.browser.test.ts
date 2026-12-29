import { expect, it } from "vitest";

import { findText } from "./ChatFind";

it("finds literal text at its original offsets when lowercasing would change the length", () => {
  const block = document.body.appendChild(document.createElement("p"));
  try {
    block.innerHTML = "İzmir <b>PAR</b>SER [v1.0] İzmir";
    const matches = (word: string) => findText(block, word).map((range) => range.toString());
    expect(matches("parser")).toEqual(["PARSER"]);
    expect(matches("İZMIR")).toEqual(["İzmir", "İzmir"]);
    expect(matches("[v1.0]")).toEqual(["[v1.0]"]);
    expect(matches("")).toEqual([]);
  } finally {
    block.remove();
  }
});

it("finds a long pasted query at its original offset", () => {
  const block = document.createElement("p");
  const query = "a".repeat(65536);
  block.textContent = "İ " + query.toUpperCase() + "!";
  const matches = findText(block, query);
  expect(matches).toHaveLength(1);
  expect(matches[0].startOffset).toBe(2);
  expect(matches[0].endOffset).toBe(2 + query.length);
});
