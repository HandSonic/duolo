export interface Line { text: string; state: "same" | "added" | "removed" }

/** The lines of two texts: those both have once, what the first has alone before what the second has in its place. */
export function diffLines(before: string, after: string): Line[] {
  const [a, b] = [before, after].map((s) => s.replace(/\r\n/g, "\n").replace(/\n+$/, "").split("\n"));
  // Beyond this a table of every pair costs more than it tells.
  if (a.length * b.length > 250_000) return [...a.map((text): Line => ({ text, state: "removed" })), ...b.map((text): Line => ({ text, state: "added" }))];
  const same = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) same[i][j] = a[i] === b[j] ? same[i + 1][j + 1] + 1 : Math.max(same[i + 1][j], same[i][j + 1]);
  const out: Line[] = [];
  let [i, j] = [0, 0];
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      out.push({ text: a[i++], state: "same" });
      j++;
    } else if (j >= b.length || (i < a.length && same[i + 1][j] >= same[i][j + 1])) out.push({ text: a[i++], state: "removed" });
    else out.push({ text: b[j++], state: "added" });
  }
  return before.trim() ? out : out.filter((l) => l.state === "added");
}
