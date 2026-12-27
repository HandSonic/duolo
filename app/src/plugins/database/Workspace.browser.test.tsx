import { act } from "react";
import { createRoot } from "react-dom/client";
import { EditorView } from "@codemirror/view";
import { beforeEach, expect, it, vi } from "vitest";
import type { Project } from "../../lib/api";
import { isMac } from "../../lib/platform";
import type { PanelContext, PluginPageProps } from "../../ui";
import type { DatabaseLibraryEntry, DatabaseOperation, DatabaseRecord } from "./api";
import { forget } from "./docs";
import { Workspace } from "./Workspace";
import "../../styles.css";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
beforeEach(forget);

const sqlite = (path: string) => ({ kind: "sqlite" as const, path });
const postgres = { kind: "postgres" as const, host: "localhost", port: 5432, database: "shop", user: "app", tls: false };
const driver = (kind: string, defaultPort: number | null = null) => ({ kind, name: kind, defaultPort, tlsPort: null, parameter: "?", quote: ['"', '"'], databaseOptional: false, client: null, extensions: [], schemes: [kind] });
const project = (id: string, name: string) => ({ id, name, root: `/${id}`, tasks: [] }) as unknown as Project;
const shop = project("shop", "Shop");
const blog = project("blog", "Blog");
const entry = (id: string, name: string, more: Partial<DatabaseLibraryEntry> = {}): DatabaseLibraryEntry => ({ id, name, target: sqlite(`/${id}.db`), projects: [], defaults: {}, ...more });
const answer = (columns: string[], rows: (string | null)[][], more = {}) => ({ columns, rows, affected: null, truncated: false, elapsedMs: 1, ...more });

/** The page over a library the test changes, with each command it got. */
async function open(options: { library: DatabaseLibraryEntry[]; project?: Project; history?: Partial<DatabaseRecord>[]; run?(op: DatabaseOperation): unknown }) {
  const box = document.body.appendChild(document.createElement("div"));
  box.style.cssText = "width: 1100px; height: 700px; display: flex;";
  const root = createRoot(box);
  let library = options.library;
  const calls: [string, Record<string, unknown>][] = [];
  /** Commands whose replies wait. */
  const held = new Map<string, Promise<void>>();
  const queries = new Set<string>();
  const command = vi.fn(async (name: string, args: Record<string, unknown>) => {
    calls.push([name, args]);
    await held.get(name);
    if (name === "library") return library;
    if (name === "drivers") return [driver("sqlite"), driver("postgres", 5432)];
    if (name === "grants" || name === "detect") return [];
    if (name === "history") return options.history ?? [];
    if (name === "test") return { version: "16", tables: 1, elapsedMs: 1, superuser: true };
    if (name === "setSavedQuery") return void (args.saved ? queries.add(args.sql as string) : queries.delete(args.sql as string));
    if (name === "add") {
      library = [...library, entry("new", "New", { projects: args.projects as string[] })];
      return "new";
    }
    if (name === "unlink") {
      library = library.map((c) => (c.id === args.id ? { ...c, projects: c.projects.filter((p) => p !== args.project) } : c));
      return null;
    }
    if (name === "run") {
      const op = args.operation as DatabaseOperation;
      const special = options.run?.(op);
      if (special) return special;
      if (op.action === "schema") return op.table ? answer([], [["id", "integer", "0", "1"], ["body", "text", "1", "0"]]) : answer([], [["public", "items"], ["public", "notes"]]);
      return answer([], []);
    }
    throw new Error(name);
  });
  const ctx = { command, call: async () => ({ value: [...queries] }) } as unknown as PanelContext;
  const props: PluginPageProps = {
    ctx, project: options.project, projects: [shop, blog], task: null, beside: false, activityRevision: 0, opened: 1,
    exportCsv: async () => {}, onReference: () => {}, onExpand: () => {}, onClose: () => {},
  };
  const settle = (ms = 30) => act(async () => new Promise((done) => setTimeout(done, ms)));
  const render = async (more: Partial<PluginPageProps> = {}) => {
    await act(async () => root.render(<Workspace {...Object.assign(props, more)} />));
    await settle();
  };
  await render();
  const all = <E extends Element = HTMLButtonElement>(selector: string) => [...box.querySelectorAll<E & HTMLElement>(selector)];
  const click = async (el: HTMLElement) => {
    await act(async () => el.click());
    await settle();
  };
  const button = (label: string) => all("button").find((b) => !b.closest("[hidden]") && (b.getAttribute("aria-label") ?? b.textContent) === label)!;
  return {
    box, calls, render, settle, all, click, button,
    press: (label: string) => click(button(label)),
    /** Statements run, without those reading what tables there are. */
    ran: () => calls.filter(([name]) => name === "run").map(([, a]) => a.operation as DatabaseOperation).filter((op) => op.action !== "schema"),
    setLibrary: async (next: DatabaseLibraryEntry[]) => {
      library = next;
      await act(async () => void window.dispatchEvent(new Event("duolo:connections-changed")));
      await settle();
    },
    /** Holds a command's replies back until the returned function is called. */
    hold(name: string) {
      let release = () => {};
      held.set(name, new Promise((done) => (release = done)));
      return async () => {
        held.delete(name);
        await act(async () => release());
        await settle();
      };
    },
    editor: async () => {
      await vi.waitFor(() => expect(box.querySelector(".db-doc:not([hidden]) .cm-editor")).not.toBeNull(), 5000);
      return EditorView.findFromDOM(box.querySelector<HTMLElement>(".db-doc:not([hidden]) .cm-editor")!)!;
    },
    async query(sql: string) {
      await click(button("New query"));
      const editor = await this.editor();
      await act(async () => editor.dispatch({ changes: { from: 0, insert: sql } }));
    },
    close: async () => {
      await act(async () => root.unmount());
      box.remove();
    },
  };
}
type Page = Awaited<ReturnType<typeof open>>;
const run = (w: Page) => w.click(w.box.querySelector<HTMLElement>(".db-doc:not([hidden]) .db-runbar .primary")!);
const field = (w: Page, label: string) => w.all<HTMLLabelElement>(".db-form label").find((l) => l.textContent === label)!.querySelector("input")!;

/** Types into a controlled input as a user would. */
function type(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

it("opens only complete statements without omitted parameters from the history", async () => {
  const w = await open({
    library: [entry("a", "A")],
    history: [
      { sql: "SELECT 1", complete: false, parameterized: false },
      { sql: "SELECT ?1", complete: true, parameterized: true },
      { sql: "SELECT 2", complete: true, parameterized: false },
    ].map((r) => ({ ...r, time: 1 })),
  });
  try {
    await w.press("Recent executions");
    expect(w.all(".db-record").map((b) => b.disabled)).toEqual([true, true, false]);
    await w.click(w.all(".db-record")[2]);
    expect((await w.editor()).state.doc.toString()).toBe("SELECT 2");
  } finally {
    await w.close();
  }
});

it("unlinks a project only after a second click", async () => {
  const w = await open({ library: [entry("a", "A", { projects: ["shop", "blog"], defaults: { shop: "read", blog: null } })] });
  try {
    await w.press("Connection and access");
    const checks = () => w.all<HTMLInputElement>(".db-access-pane .db-check").map((c) => c.checked);
    expect(checks()).toEqual([true, true]);
    await w.click(w.all<HTMLInputElement>(".db-access-pane .db-check")[0]);
    expect(w.calls.some(([name]) => name === "unlink")).toBe(false);
    await w.click(w.box.querySelector<HTMLElement>(".db-unlink .danger")!);
    expect(w.calls).toContainEqual(["unlink", { project: "shop", id: "a" }]);
    expect(checks()).toEqual([false, true]);
  } finally {
    await w.close();
  }
});

it("lists the project's connections first and keeps each one's SQL", async () => {
  const w = await open({ library: [entry("a", "A"), entry("b", "B", { projects: ["shop"] })], project: shop });
  try {
    expect(w.box.querySelector(".db-switch")!.textContent).toBe("B");
    await w.query("SELECT 42");
    await w.click(w.box.querySelector<HTMLElement>(".db-switch")!);
    expect(w.all(".db-tree .menu-list .menu-item > .ellipsis").map((e) => e.textContent)).toEqual(["B", "A"]);
    await w.click(w.all(".db-tree .menu-list .menu-item")[1]);
    expect(w.box.querySelector(".db-switch")!.textContent).toBe("A");
    await w.click(w.all<HTMLElement>(".db-tabbar [role=tab]")[0]);
    expect(w.box.querySelector(".db-switch")!.textContent).toBe("B");
    expect((await w.editor()).state.doc.toString()).toBe("SELECT 42");
  } finally {
    await w.close();
  }
});

it("sends a saved form once and shows the new connection", async () => {
  const w = await open({ library: [], project: shop });
  try {
    // Nothing yet: the form is there at once.
    expect(w.box.querySelector(".db-form")).not.toBeNull();
    await act(async () => type(w.box.querySelector<HTMLInputElement>(".db-row input")!, "/new.db"));
    const release = w.hold("library");
    await w.click(w.box.querySelector<HTMLElement>(".db-form-foot .primary")!);
    // Saved, the list still loading: no form to send again.
    expect(w.box.querySelector(".db-form")).toBeNull();
    await release();
    expect(w.calls.filter(([name]) => name === "add")).toEqual([["add", expect.objectContaining({ projects: ["shop"] })]]);
    expect(w.box.querySelector(".db-switch")!.textContent).toBe("New");
  } finally {
    await w.close();
  }
});

it("adds a connection through an SSH server, leaving out what is empty", async () => {
  const w = await open({ library: [] });
  try {
    await w.click(w.all(".db-kinds button").find((b) => b.textContent!.endsWith("postgres"))!);
    await act(async () => type(field(w, "Database name"), "shop"));
    await act(async () => type(field(w, "Username"), "app"));
    await w.click(w.all<HTMLLabelElement>(".db-tls").find((l) => l.textContent === "Connect through an SSH server")!.querySelector("input")!);
    await act(async () => type(field(w, "SSH server"), "bastion"));
    await act(async () => type(field(w, "SSH password"), "secret"));
    await w.press("Test connection");
    const tested = w.calls.filter(([name]) => name === "test").map(([, args]) => args);
    expect(JSON.parse(JSON.stringify(tested))).toEqual([{ id: null, target: { ...postgres, ssh: { host: "bastion" } }, password: "", ssh_password: "secret" }]);
    expect(w.box.querySelector(".db-form")!.textContent).toContain("This account is a superuser.");
  } finally {
    await w.close();
  }
});

it("closes what came from a connection that went away or leads elsewhere, and keeps SQL written for it", async () => {
  const w = await open({ library: [entry("a", "A"), entry("b", "B")] });
  try {
    await w.query("SELECT 1");
    await w.click(w.all(".db-item.is-table button")[0]);
    expect(w.all(".db-tabbar [role=tab]")).toHaveLength(2);
    await w.setLibrary([entry("a", "A", { target: sqlite("/other.db") }), entry("b", "B")]);
    expect(w.all(".db-tabbar [role=tab]")).toHaveLength(1);
    expect((await w.editor()).state.doc.toString()).toBe("SELECT 1");
    await w.setLibrary([entry("b", "B")]);
    expect(w.all(".db-tabbar [role=tab]")).toHaveLength(0);
    expect(w.box.querySelector(".db-switch")!.textContent).toBe("B");
  } finally {
    await w.close();
  }
});

it("saves a query for every tab of the connection, and takes it out again", async () => {
  const w = await open({ library: [entry("a", "A")] });
  const saved = () => w.all(".db-item:not(.is-table)").map((e) => e.textContent);
  try {
    await w.query("SELECT 1");
    await w.press("Save SQL locally");
    await w.query("SELECT 2");
    await w.press("Save SQL locally");
    expect(saved()).toEqual(["SELECT 1", "SELECT 2"]);
    await w.press("Remove saved SQL");
    expect(saved()).toEqual(["SELECT 1"]);
  } finally {
    await w.close();
  }
});

/** 450 rows, whose second one holds a long value. */
const many = (op: DatabaseOperation) => {
  if (op.action === "schema") return null;
  const rows = Array.from({ length: 450 }, (_, i) => [String(i + 1), i === 1 ? "long".repeat(300) : "short"]);
  const from = op.offset ?? 0;
  // The second page is a short one: it had room for fewer rows.
  const page = rows.slice(from, from + (from === 200 ? 50 : 200));
  return answer(["id", "body"], page, { truncated: from + page.length < rows.length, cut: from ? undefined : [[1, 1]] });
};

it("turns pages that hold different numbers of rows, and starts over with a new run", async () => {
  const w = await open({ library: [entry("a", "A", { target: postgres })], run: many });
  const range = () => w.box.querySelector(".db-pager small")?.textContent;
  const firstRow = () => w.box.querySelector("tbody .db-rownum")!.textContent;
  try {
    await w.query("SELECT * FROM items");
    await run(w);
    expect(range()).toBe("Rows 1–200");
    expect(w.box.querySelector(".db-pager")!.textContent).toContain("Without ORDER BY");
    await w.press("Next page");
    expect([range(), firstRow()]).toEqual(["Rows 201–250", "201"]);
    await w.press("Next page");
    expect(range()).toBe("Rows 251–450");
    expect(w.button("Next page").disabled).toBe(true);
    await w.press("Previous page");
    await w.press("Previous page");
    expect([range(), firstRow()]).toEqual(["Rows 1–200", "1"]);
    expect(w.ran().map((op) => op.offset)).toEqual([undefined, 200, 250, 200, 0]);
    await w.press("Next page");
    await run(w);
    expect(range()).toBe("Rows 1–200");
    expect(w.ran().pop()!.offset).toBeUndefined();
  } finally {
    await w.close();
  }
});

it("asks for all of a value that was cut short, and says when another one is in its place", async () => {
  const whole = "long".repeat(300) + " and the end";
  let moved = false;
  const w = await open({
    library: [entry("a", "A", { target: postgres })],
    run: (op) => (op.cell === undefined ? many(op) : answer(["body"], [[moved ? "short" : whole]])),
  });
  try {
    await w.query("SELECT * FROM items ORDER BY id");
    await run(w);
    await w.press("Show the whole value");
    expect(w.ran()[1]).toEqual({ action: "query", sql: "SELECT * FROM items ORDER BY id", offset: 1, cell: 1 });
    expect(w.box.querySelector(".db-value pre")!.textContent).toBe(whole);
    await w.click(w.box.querySelector<HTMLElement>('.db-value button[aria-label="Close"]')!);
    expect(w.box.querySelector(".db-value")).toBeNull();
    moved = true;
    await w.press("Show the whole value");
    expect(w.box.querySelector(".db-value [role=alert]")!.textContent).toContain("add ORDER BY");
  } finally {
    await w.close();
  }
});

it("runs a statement that changes data only after it is confirmed", async () => {
  const w = await open({ library: [entry("a", "A")], run: (op) => (op.action === "execute" ? answer([], [], { affected: 3 }) : null) });
  try {
    await w.query("DELETE FROM items");
    await run(w);
    expect(w.ran()).toEqual([]);
    await w.click(w.box.querySelector<HTMLElement>(".db-message .primary")!);
    expect(w.ran()).toEqual([{ action: "execute", sql: "DELETE FROM items" }]);
  } finally {
    await w.close();
  }
});

/** Opens the table `items` with two rows and returns helpers for its cells. */
async function table(affected: (sql: string) => number, now: (string | null)[][] = [["1", "one"], ["2", null]]) {
  const w = await open({
    library: [entry("a", "A", { target: postgres })],
    run: (op) => {
      if (op.action === "execute") return answer([], [], { affected: affected(op.sql!) });
      if (op.action !== "query" || !op.sql!.includes("items")) return null;
      // Read again by key before saving: as the rows are by then.
      return answer(["id", "body"], / WHERE \(/.test(op.sql!) ? now.filter(([id]) => new RegExp(`= '?${id}'?\\)`).test(op.sql!)) : [["1", "one"], ["2", null]]);
    },
  });
  await w.click(w.all(".db-item.is-table button")[0]);
  const cell = (row: number, column: number) => w.box.querySelector<HTMLElement>(`tr[data-row="${row}"] td:nth-child(${column + 2})`)!;
  const edit = async (row: number, column: number, value: string) => {
    await act(async () => cell(row, column).dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
    const input = w.box.querySelector<HTMLInputElement>(".db-cell-box")!;
    await act(async () => type(input, value));
    await act(async () => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
  };
  return { w, cell, edit };
}

it("keeps changes to a table in the grid until they are saved, by key", async () => {
  const { w, cell, edit } = await table(() => 1);
  try {
    await edit(0, 1, "it's");
    expect(cell(0, 1).className).toContain("is-changed");
    expect(w.ran().some((op) => op.action === "execute")).toBe(false);
    expect(w.box.querySelector(".db-pending")!.textContent).toBe("1 unsaved change");
    await w.click(w.box.querySelector<HTMLElement>(".db-foot .primary")!);
    const [saved, ...others] = w.ran().filter((op) => op.action === "execute");
    expect(others).toEqual([]);
    expect(saved.sql).toMatch(/^UPDATE .*items.* SET .*body.* = 'it''s' WHERE .*id.* = '?1'?$/);
    expect(w.box.querySelector(".db-pending")).toBeNull();
  } finally {
    await w.close();
  }
});

it("doesn't write over what somebody else changed meanwhile, and saves the rest", async () => {
  const { w, edit } = await table(() => 1, [["1", "theirs"], ["2", null]]);
  try {
    await edit(0, 1, "mine");
    await edit(1, 1, "also mine");
    await w.click(w.box.querySelector<HTMLElement>(".db-foot .primary")!);
    const saved = w.ran().filter((op) => op.action === "execute").map((op) => op.sql);
    expect(saved).toHaveLength(1);
    expect(saved[0]).toContain("'also mine'");
    expect(w.box.querySelector(".db-strip")!.textContent).toContain("changed or deleted elsewhere");
    expect(w.box.querySelector(".db-pending")!.textContent).toBe("1 unsaved change");
  } finally {
    await w.close();
  }
});

it("saves what is still being typed, in a cell and in the row's details", async () => {
  const { w, cell } = await table(() => 1);
  const save = async (el: HTMLElement) => {
    const e = new KeyboardEvent("keydown", { key: "s", code: "KeyS", bubbles: true, cancelable: true, ...(isMac ? { metaKey: true } : { ctrlKey: true }) });
    await act(async () => void el.dispatchEvent(e));
    await w.settle();
    return e.defaultPrevented;
  };
  const saved = () => w.ran().filter((op) => op.action === "execute").map((op) => op.sql).slice(-1)[0];
  try {
    await act(async () => cell(0, 1).dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
    const box = w.box.querySelector<HTMLInputElement>(".db-cell-box")!;
    await act(async () => type(box, "in the cell"));
    expect(await save(box)).toBe(true);
    expect(saved()).toContain("'in the cell'");
    await act(async () => cell(0, 1).dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));
    await w.press("Row details");
    const field = w.all<HTMLInputElement>(".db-inspector input")[1];
    field.focus();
    await act(async () => type(field, "in the details"));
    expect(await save(field)).toBe(true);
    expect(saved()).toContain("'in the details'");
    expect(w.box.querySelector(".db-pending")).toBeNull();
  } finally {
    await w.close();
  }
});

it("keeps the change and says so when its row is gone, and asks before closing it away", async () => {
  const { w, edit } = await table(() => 0);
  try {
    await edit(0, 1, "new");
    await w.click(w.box.querySelector<HTMLElement>(".db-foot .primary")!);
    expect(w.box.querySelector(".db-strip")!.textContent).toContain("changed or deleted elsewhere");
    expect(w.box.querySelector(".db-pending")).not.toBeNull();
    await w.click(w.box.querySelector<HTMLElement>(".sp-tab-close")!);
    expect(w.box.querySelector(".db-message")!.textContent).toContain("discards 1 unsaved change");
    await w.click(w.box.querySelector<HTMLElement>(".db-message .danger")!);
    expect(w.all(".db-tabbar [role=tab]")).toHaveLength(0);
  } finally {
    await w.close();
  }
});

it("goes to a table by name", async () => {
  const w = await open({ library: [entry("a", "A")] });
  try {
    await w.click(w.box.querySelector<HTMLElement>(".db-address")!);
    await act(async () => type(w.box.querySelector<HTMLInputElement>(".db-quick input")!, "note"));
    await w.settle(180);
    expect(w.box.querySelector(".db-quick .is-on")!.textContent).toContain("notes");
    await act(async () => w.box.querySelector(".db-quick input")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
    await w.settle();
    expect(w.box.querySelector('.db-tabbar [aria-selected="true"]')!.textContent).toBe("notes");
  } finally {
    await w.close();
  }
});

it("offers a statement's tables and columns while it is typed", async () => {
  const w = await open({ library: [entry("a", "A")] });
  try {
    await w.query("");
    const editor = await w.editor();
    const offered = async (text: string, wanted: string) => {
      await act(async () => editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: text }, selection: { anchor: text.length }, userEvent: "input.type" }));
      await vi.waitFor(() => expect(w.all(".cm-completionLabel").map((o) => o.textContent)).toContain(wanted), 3000);
    };
    await offered("SELECT * FROM no", "notes");
    await offered("SELECT * FROM notes n WHERE n.b", "body");
  } finally {
    await w.close();
  }
});

it("lists a table made by a statement at once", async () => {
  let made = false;
  const w = await open({
    library: [entry("a", "A")],
    run: (op) => {
      if (op.action === "execute") made = true;
      return op.action === "schema" && !op.table && made ? answer([], [["public", "items"], ["public", "fresh"]]) : undefined;
    },
  });
  try {
    await w.query("CREATE TABLE fresh (id int)");
    await run(w);
    await w.click(w.box.querySelector<HTMLElement>(".db-message .primary")!);
    expect(w.box.querySelector('.db-item button[title="fresh"]')).not.toBeNull();
  } finally {
    await w.close();
  }
});

it("scrolls to the last of many projects", async () => {
  const w = await open({ library: [entry("a", "A")] });
  try {
    await w.render({ projects: Array.from({ length: 30 }, (_, i) => project(`p${i}`, `Project ${i}`)) });
    await w.press("Connection and access");
    const card = w.box.querySelector<HTMLElement>(".db-access-pane .db-card")!;
    expect(card.scrollHeight).toBeLessThanOrEqual(card.clientHeight + 1);
  } finally {
    await w.close();
  }
});
