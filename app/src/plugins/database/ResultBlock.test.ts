import { expect, it } from "vitest";
import { titleOf } from "./ResultBlock";

it("strips comments from generated titles without cutting quoted SQL", () => {
  expect(titleOf(`-- summary
    SELECT 'a--b', "/*name*/" /* note */ FROM t -- end`)).toBe(`SELECT 'a--b', "/*name*/" FROM t`);
  expect(titleOf("SELECT 'it''s /*ok*/', $$--ok$$; -- note")).toBe("SELECT 'it''s /*ok*/', $$--ok$$;");
  expect(titleOf("SELECT/* words */1", "My -- title")).toBe("My -- title");
  expect(titleOf("SELECT/* words */1")).toBe("SELECT 1");
});

it("does not split a character at the title limit", () => {
  const start = "SELECT " + "x".repeat(63);
  expect(titleOf(start + "😀 end")).toBe(start + "…");
});
