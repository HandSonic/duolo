// How a result is best drawn, from its shape alone.
import { measures } from "./analysis";
import type { DatabaseResult } from "./api";

/** `names` and `values`: one each per row, in the order to draw them. */
export interface Shape { form: "line" | "bars" | "columns"; measure: number; names: string[]; values: number[] }

const DATE = /^\d{4}(-\d\d?(-\d\d?([ T]\d\d:\d\d.*)?)?|[/.]\d\d?([/.]\d\d?)?|-?Q[1-4]|-?W\d\d?)$/;
/** More bars than this say nothing a table doesn't. */
const MOST = 60;

/** The chart a result starts with; null when it is better read as a table. `measure`: the column asked for. */
export function shapeOf(result: DatabaseResult, measure?: string): Shape | null {
  const { columns, rows } = result;
  if (rows.length < 2 || columns.length < 2) return null;
  const metrics = measures(result);
  // Without a request, chart a name followed only by numbers.
  let chosen = metrics.length === columns.length - 1 ? metrics[0] : undefined;
  if (measure) {
    // Resolve the name before checking its values. A different numeric column could tell a different story.
    const exact = columns.includes(measure);
    const matches = columns.map((name) => exact ? name === measure : name.toLowerCase() === measure.toLowerCase());
    const index = matches.indexOf(true);
    if (index < 0 || index !== matches.lastIndexOf(true)) return null;
    chosen = metrics.find((m) => m.i === index);
  }
  if (!chosen) return null;
  // Several rows of one name are told apart by another column, which no chart here shows.
  if (new Set(rows.map((r) => r[0])).size < rows.length) return null;
  const dated = rows.length >= 3 && rows.every((r) => DATE.test(r[0]?.trim() ?? ""));
  if (!dated && rows.length > MOST) return null;
  // Time runs to the right, however the rows were sorted. Everything else keeps the order asked for.
  const order = rows.map((_, i) => i);
  if (dated) order.sort((a, b) => rows[a][0]!.localeCompare(rows[b][0]!, "en", { numeric: true }));
  return { form: dated ? "line" : rows.length <= 12 ? "bars" : "columns", measure: chosen.i, names: order.map((i) => rows[i][0] ?? "NULL"), values: order.map((i) => chosen.values[i]) };
}
