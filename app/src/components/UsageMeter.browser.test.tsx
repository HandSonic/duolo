import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import "../styles.css";
import { loadAccountPlugins } from "../lib/accountPlugins";
import {
  api,
  type AccountUsage,
  type Agent,
  type AppUpdate,
  type PluginEntry,
  type PluginWidget,
  type ProviderUsage,
  type Snapshot,
  type Task,
  type UsageWindow,
} from "../lib/api";
import { loadBundledPlugins } from "../lib/bundledPlugins";
import { loadPlugins } from "../lib/plugins";
import type { View } from "../App";
import { WINDOWS } from "../plugins/views";
import type { ConfirmSpec } from "./Confirm";
import { loadPluginWindows } from "./PluginGuard";
import { Sidebar } from "./Sidebar";
import { TaskContext } from "./TaskContext";
import { TaskFooter } from "./TaskFooter";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const WIDTHS = [220, 248, 272, 360, 440] as const;

let root: Root | null = null;

function win(
  minutes: number,
  percent: number,
  model: string | null = null,
  level: UsageWindow["level"] = percent >= 95 ? "critical" : percent >= 80 ? "warning" : "normal",
): UsageWindow {
  return { minutes, percent, model, resetsAt: null, runsOutAt: null, level };
}

function usageOf(overrides: Partial<AccountUsage> & Pick<AccountUsage, "agent">): AccountUsage {
  return {
    account: "",
    source: "default",
    email: "dev@example.com",
    plan: "Pro",
    renewsAt: null,
    windows: [],
    extra: null,
    resetCredits: null,
    checkedAt: 1_700_000_000,
    problem: null,
    ...overrides,
  };
}

const agent: Agent = {
  id: 1,
  kind: "pool-windows",
  name: "Antigravity",
  role: "writer",
  status: "running",
  session: 8,
  surface: "terminal",
} as unknown as Agent;

const task: Task = {
  id: 7,
  title: "Fix sidebar footer",
  untitled: false,
  branch: "duolo/fix-sidebar",
  inPlace: true,
  state: "writing",
  worktree: "/tmp/wt",
  account: null,
  agents: [agent],
} as unknown as Task;

const snapshot = (running: number): Snapshot =>
  ({
    projects: [
      {
        id: "proj-1",
        name: "duolo",
        root: "/tmp/duolo",
        tasks: [task],
      },
    ],
    automations: [],
    automationsProject: null,
    bot: null,
    dispatch: false,
    botProject: null,
    plans: [],
    botAsk: null,
    running,
    needsInput: 0,
  }) as unknown as Snapshot;

const appUpdate: AppUpdate = {
  version: "0.3.0",
  notes: null,
  ready: true,
};

function visibleLeafItems(container: HTMLElement): HTMLElement[] {
  // The footer's phone and plugin buttons sit in one scrolling group; count them one by one.
  const children = [...container.children].flatMap((el) => (el.classList.contains("foot-icons") ? [...el.children] : [el]));
  return children.filter((el): el is HTMLElement => {
    if (!(el instanceof HTMLElement)) return false;
    if (el.classList.contains("grow")) return false;
    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  });
}

function assertNoHorizontalOverlap(items: HTMLElement[], context: string) {
  const ordered = [...items].sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);
  for (let i = 1; i < ordered.length; i++) {
    const prev = ordered[i - 1].getBoundingClientRect();
    const next = ordered[i].getBoundingClientRect();
    expect(prev.right, `${context}: item ${i - 1} overlaps item ${i}`).toBeLessThanOrEqual(next.left + 0.5);
  }
}

async function waitFrame() {
  await act(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
}

beforeAll(loadPluginWindows);
beforeEach(async () => {
  localStorage.clear();
  localStorage.setItem("duolo.phoneCardDismissed", "1");
  mockIPC(() => undefined, { shouldMockEvents: true });

  vi.spyOn(api, "agentPlugins").mockResolvedValue([
    { id: "pool-windows", name: "Antigravity", accounts: true },
    { id: "model-windows", name: "Gemini CLI", accounts: true },
    { id: "completions-pool", name: "GitHub Copilot", accounts: true },
    { id: "demand-pool", name: "Cursor", accounts: true },
    { id: "credit-account", name: "Codex", accounts: true },
    { id: "spend-account", name: "Claude Code", accounts: true },
    { id: "prepaid-account", name: "DeepSeek", accounts: true },
  ] as Awaited<ReturnType<typeof api.agentPlugins>>);
  await loadPlugins();

  vi.spyOn(api, "accountPlugins").mockResolvedValue({ meter: true, tokens: true });
  await loadAccountPlugins();

  const nativeView = [...WINDOWS.keys()][0] ?? "database";
  const entries: PluginEntry[] = [
    {
      id: "dock-1",
      plugin: "builtin-dock",
      slot: "app.dock",
      title: "Dock Tool",
      icon: "database",
      panel: { native: nativeView, title: "Dock Tool", blocks: [] },
    } as unknown as PluginEntry,
    {
      id: "footer-1",
      plugin: "builtin-footer",
      slot: "sidebar.footer",
      title: "Footer Tool",
      icon: "terminal",
      panel: { native: nativeView, title: "Footer Tool", blocks: [] },
    } as unknown as PluginEntry,
  ];
  const widgets: PluginWidget[] = [
    { id: "w-1", label: "Widget", placement: "float", blocks: [] },
    ...[1, 2, 3].map((n): PluginWidget => ({
      id: `status-${n}`, label: `Status ${n}`, placement: "dock:statusbar", blocks: [],
    })),
  ];
  vi.spyOn(api, "plugins").mockResolvedValue({
    plugins: [],
    widgets,
    views: [{ view: nativeView, plugin: "builtin-dock" }],
    entries,
    natives: [],
  } as unknown as Awaited<ReturnType<typeof api.plugins>>);
  await loadBundledPlugins();

  vi.spyOn(api, "reportedUsage").mockResolvedValue([]);
  vi.spyOn(api, "linkStatus").mockResolvedValue({ state: "online" });
  vi.spyOn(api, "linkPhones").mockResolvedValue([{ id: "p1", name: "Phone", platform: "ios", online: true, pairedAt: 1 }]);
  vi.spyOn(api, "agentAccounts").mockResolvedValue([
    { id: "", source: "default", email: "dev@example.com", signedIn: true, chosen: true },
  ]);
  vi.spyOn(api, "agentUsage").mockResolvedValue([]);
  vi.spyOn(api, "autoSwitchAccount").mockResolvedValue(false);
  vi.spyOn(api, "taskActions").mockResolvedValue([]);
  vi.spyOn(api, "taskEvents").mockResolvedValue([]);
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  document.body.innerHTML = "";
  localStorage.clear();
  clearMocks();
  vi.restoreAllMocks();
});

async function renderShell(
  usage: AccountUsage | null,
  options: {
    running?: number;
    reported?: ProviderUsage[];
    view?: View;
    onConfirm?(spec: ConfirmSpec): void;
    onError?(err: unknown): void;
  } = {},
) {
  vi.spyOn(api, "accountUsage").mockResolvedValue(usage);
  if (options.reported) vi.spyOn(api, "reportedUsage").mockResolvedValue(options.reported);
  const host = document.body.appendChild(document.createElement("div"));
  host.style.cssText = "width: 960px; height: 600px;";
  root = createRoot(host);
  const draw = (view: View, snap: Snapshot) =>
    root!.render(
      <TaskContext task={task}>
        <div className="app" style={{ width: 960, height: 600 }}>
          <Sidebar
            snap={snap}
            preparing={[]}
            cloning={null}
            onConfirm={options.onConfirm ?? (() => {})}
            onOpenSettings={() => {}}
            appUpdate={appUpdate}
            updating={false}
            onInstallUpdate={() => {}}
            onRefreshEnv={() => {}}
            agentUpdates={[]}
            onDismissAgentUpdate={() => {}}
            view={view}
            focusSearch={0}
            onNewTask={() => {}}
            onNewTaskWith={() => {}}
            onHistory={() => {}}
            onOpenTask={() => {}}
            panes={[]}
            onShowProject={() => {}}
            onRemoveProject={() => {}}
            onAutomations={() => {}}
            onTokens={() => {}}
            onNotes={() => {}}
            page={null}
            onPage={() => {}}
            onClosePane={() => {}}
            onOpenShell={() => {}}
            onOpenShellTab={() => {}}
            onOpenBeside={() => {}}
            onOpenReview={() => {}}
            onOpenBot={() => {}}
            onHandoff={() => {}}
            onCloseTask={() => {}}
            onAddProject={() => {}}
            onJumpToWaiting={() => {}}
            commands={[]}
            onError={options.onError ?? (() => {})}
          />
          <main className="main">
            <div className="task-main" style={{ flex: 1, display: "flex", flexDirection: "column" }}>
              <div style={{ flex: 1 }} />
              <TaskFooter
                task={task}
                agent={agent}
                context={false}
                bot={false}
                onHandoff={() => {}}
                onConfirm={() => {}}
                onCloseTask={() => {}}
                onError={() => {}}
              />
            </div>
          </main>
        </div>
      </TaskContext>,
    );
  const show = async (view: View, snap = snapshot(options.running ?? 1)) => {
    await act(async () => draw(view, snap));
    await waitFrame();
  };
  await show(options.view ?? { kind: "task", task: task.id });
  return show;
}

const CASES: { name: string; usage: AccountUsage }[] = [
  {
    name: "Antigravity shared Gemini dual windows",
    usage: usageOf({
      agent: "pool-windows",
      windows: [
        win(300, 27, "Gemini"),
        win(300, 12, "Claude & GPT"),
        win(10080, 19, "Gemini"),
        win(10080, 5, "Claude & GPT"),
      ],
    }),
  },
  {
    name: "Antigravity shared Claude & GPT dual windows",
    usage: usageOf({
      agent: "pool-windows",
      windows: [
        win(300, 12, "Gemini"),
        win(300, 82, "Claude & GPT", "warning"),
        win(10080, 7, "Gemini"),
        win(10080, 44, "Claude & GPT"),
      ],
    }),
  },
  {
    name: "Gemini CLI distinct long model names",
    usage: usageOf({
      agent: "model-windows",
      windows: [win(1440, 42, "2.5 Flash Lite"), win(10080, 68, "3.1 Pro")],
    }),
  },
  {
    name: "Asymmetric model names at full usage",
    usage: usageOf({
      agent: "model-windows",
      windows: [win(1440, 100, "Flash".repeat(30)), win(10080, 100, "Pro")],
    }),
  },
  {
    name: "Copilot single pool window",
    usage: usageOf({
      agent: "completions-pool",
      windows: [win(43200, 42, "Completions")],
    }),
  },
  {
    name: "Cursor single pool window",
    usage: usageOf({
      agent: "demand-pool",
      windows: [win(43200, 15, "On-demand")],
    }),
  },
  {
    name: "Codex/Claude account-wide dual windows",
    usage: usageOf({
      agent: "credit-account",
      windows: [win(300, 84, null, "warning"), win(10080, 96, null, "critical")],
    }),
  },
  {
    name: "DeepSeek prepaid balance extra",
    usage: usageOf({
      agent: "prepaid-account",
      extra: { kind: "balance", currency: "CNY", balance: 88 },
    }),
  },
  {
    name: "Claude extra spend",
    usage: usageOf({
      agent: "spend-account",
      extra: { kind: "spend", currency: "USD", spent: 12.34, limit: 50 },
    }),
  },
  {
    name: "Codex credits extra",
    usage: usageOf({
      agent: "credit-account",
      extra: { kind: "credits", balance: 1200, unlimited: false },
    }),
  },
  {
    name: "Loading state",
    usage: usageOf({
      agent: "spend-account",
      checkedAt: null,
      windows: [],
      extra: null,
      problem: null,
    }),
  },
  {
    name: "Problem state",
    usage: usageOf({
      agent: "spend-account",
      checkedAt: null,
      windows: [],
      extra: null,
      problem: "signedOut",
    }),
  },
];

describe("Sidebar footer and quota balls", () => {
  it("keeps Settings clickable and all three status widgets available through the launcher", async () => {
    await renderShell(null, { running: 12 });
    const sidebar = document.querySelector<HTMLElement>(".sidebar")!;
    const foot = document.querySelector<HTMLElement>(".sidebar-foot")!;
    const settings = foot.lastElementChild as HTMLButtonElement;
    const launcher = foot.querySelector<HTMLButtonElement>(".widget-launcher")!;
    for (const width of [...WIDTHS, 220]) {
      sidebar.style.width = `${width}px`;
      await waitFrame();
      const rect = settings.getBoundingClientRect();
      expect(rect.right, `Settings at ${width}px`).toBeLessThan(foot.getBoundingClientRect().right - 3);
      expect(document.elementFromPoint(rect.left + 2, rect.top + 13)?.closest("button")).toBe(settings);
      const buttons = [...foot.querySelectorAll("button")].filter(
        (button) => button.offsetWidth && getComputedStyle(button).visibility === "visible",
      );
      assertNoHorizontalOverlap(buttons, `footer at ${width}px`);
      const shortcuts = buttons.filter((button) => button.classList.contains("widget-status"));
      if (width === 220) expect(shortcuts).toHaveLength(0);
      if (width === 360) {
        expect(shortcuts.length).toBeGreaterThan(0);
        expect(shortcuts.length).toBeLessThan(3);
      }
      if (width === 440) expect(shortcuts).toHaveLength(3);
    }
    await act(async () => launcher.click());
    const picker = document.querySelector<HTMLSelectElement>(".widget-head select")!;
    expect([...picker.options].map((option) => option.value)).toEqual(["w-1", "status-1", "status-2", "status-3"]);
    await act(async () => {
      picker.value = "status-3";
      picker.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(document.querySelector(".widget-float")?.getAttribute("aria-label")).toBe("Status 3");
  });

  it.each(CASES)("keeps the footer and its quota balls aligned with zero overlap across 220–440px: $name", async ({ name, usage }) => {
    await renderShell(usage, { running: 12 });
    const sidebar = document.querySelector<HTMLElement>(".sidebar")!;
    const resizer = document.querySelector<HTMLElement>(".sidebar-resizer")!;
    const foot = document.querySelector<HTMLElement>(".sidebar-foot")!;
    const taskFoot = document.querySelector<HTMLElement>(".task-footer")!;
    const meter = document.querySelector<HTMLButtonElement>(".usage-meter")!;

    expect(meter).not.toBeNull();
    // First in the footer, so the running count coming and going doesn't move it.
    expect(foot.firstElementChild).toBe(meter);
    // Sidebar must not clip the 6px drag handle extending 3px past its right edge.
    const sidebarStyle = getComputedStyle(sidebar);
    expect(sidebarStyle.overflowX).not.toBe("hidden");
    expect(sidebarStyle.overflowY).not.toBe("hidden");

    for (const width of WIDTHS) {
      sidebar.style.width = `${width}px`;
      await waitFrame();

      const sideRect = sidebar.getBoundingClientRect();
      const resizerRect = resizer.getBoundingClientRect();
      const footRect = foot.getBoundingClientRect();
      const taskFootRect = taskFoot.getBoundingClientRect();
      const meterRect = meter.getBoundingClientRect();
      const ctx = `${name} @ ${width}px`;

      // 1. Footer height and horizontal alignment with .task-footer.
      expect(footRect.height, ctx).toBe(34);
      expect(footRect.top, ctx).toBeCloseTo(taskFootRect.top, 0);
      expect(footRect.bottom, ctx).toBeCloseTo(taskFootRect.bottom, 0);

      // 2. Resizer hit target stays 6px wide and straddles the right border.
      expect(resizerRect.width, ctx).toBe(6);
      expect(resizerRect.left, ctx).toBeLessThan(sideRect.right);
      expect(resizerRect.right, ctx).toBeGreaterThan(sideRect.right);
      // A correctly sized handle can still be covered by the adjacent task footer.
      for (let x = resizerRect.left; x < resizerRect.right; x++) {
        expect(document.elementFromPoint(x, footRect.top + 17), ctx).toBe(resizer);
      }

      // 3. Footer items: the balls, the running count and 5 icon buttons, zero overlap, clear of resizer left edge.
      const footItems = visibleLeafItems(foot);
      expect(footItems.length, ctx).toBeGreaterThanOrEqual(7);
      assertNoHorizontalOverlap(footItems, `sidebar-foot (${ctx})`);
      const rightmost = footItems.reduce((a, b) =>
        a.getBoundingClientRect().right >= b.getBoundingClientRect().right ? a : b,
      );
      expect(rightmost.getBoundingClientRect().right, `${ctx}: rightmost button encroaches resizer`).toBeLessThan(
        footRect.right - 3,
      );
      expect(rightmost.getBoundingClientRect().right, `${ctx}: rightmost button enters task-footer`).toBeLessThan(
        taskFootRect.left,
      );
      expect(foot.scrollWidth, `${ctx}: footer horizontal overflow`).toBeLessThanOrEqual(foot.clientWidth + 1);

      // 4. The balls: whole, round and in the footer; percentages all shown or all gone, never cut off.
      expect(meterRect.top, ctx).toBeGreaterThanOrEqual(footRect.top);
      expect(meterRect.bottom, ctx).toBeLessThanOrEqual(footRect.bottom);
      const rows = [...meter.querySelectorAll<HTMLElement>(".usage-row")].filter(
        (el) => getComputedStyle(el).display !== "none",
      );
      assertNoHorizontalOverlap(rows, `quota balls (${ctx})`);
      for (const row of rows) {
        const ball = row.querySelector<HTMLElement>(".usage-ball")!.getBoundingClientRect();
        expect([ball.width, ball.height], ctx).toEqual([18, 18]);
        expect(row.getBoundingClientRect().right, ctx).toBeLessThanOrEqual(meterRect.right + 0.5);
        assertNoHorizontalOverlap(visibleLeafItems(row), `quota ball parts (${ctx})`);
      }
      const percents = rows.map((row) => row.querySelector<HTMLElement>(".usage-pct")?.offsetWidth ?? 0);
      expect(new Set(percents.map((w) => w > 0)).size, `${ctx}: ${percents}`).toBeLessThanOrEqual(1);
      const extra = meter.querySelector<HTMLElement>(".usage-extra");
      if (extra) expect(extra.getBoundingClientRect().right, ctx).toBeLessThanOrEqual(meterRect.right + 0.5);
    }
  });

  it("fills each ball as far as its window is used and puts the numbers in the button's label", async () => {
    await renderShell(usageOf({ agent: "credit-account", windows: [win(300, 25), win(10080, 100)] }));
    const meter = document.querySelector<HTMLElement>(".usage-meter")!;
    const fills = [...meter.querySelectorAll<HTMLElement>(".usage-ball-fill")].map((el) => el.style.transform);
    expect(fills).toEqual(["translateY(75%)", "translateY(0%)"]);
    expect([...meter.querySelectorAll(".usage-ball-label")].map((el) => el.textContent)).toEqual(["5h", "7d"]);
    expect(meter.getAttribute("aria-label")).toContain("5h 25% · 7d 100%");
  });

  it("says in its label why there is nothing in the ball", async () => {
    await renderShell(usageOf({ agent: "spend-account", checkedAt: null, problem: "signedOut" }));
    const meter = document.querySelector<HTMLElement>(".usage-meter")!;
    expect(meter.querySelector(".usage-ball-label")!.textContent).toBe("–");
    expect(meter.title).toContain("Not signed in");
  });

  it("drops the percentages when the footer fills up and brings them back when there is room", async () => {
    await renderShell(usageOf({ agent: "credit-account", windows: [win(300, 84), win(10080, 96)] }), { running: 12 });
    const sidebar = document.querySelector<HTMLElement>(".sidebar")!;
    const meter = document.querySelector<HTMLElement>(".usage-meter")!;
    const percents = () => [...meter.querySelectorAll<HTMLElement>(".usage-pct")].filter((el) => el.offsetWidth).length;
    for (const [width, shown] of [[220, 0], [440, 2], [220, 0]]) {
      sidebar.style.width = `${width}px`;
      await waitFrame();
      expect(percents(), `at ${width}px`).toBe(shown);
      expect(meter.querySelectorAll(".usage-ball")).toHaveLength(2);
    }
  });

  it("keeps the most urgent window visible when 3+ windows collapse at 220px", async () => {
    await renderShell(
      usageOf({
        agent: "model-windows",
        windows: [
          win(300, 12, "Flash", "normal"),
          win(1440, 97, "Pro", "critical"),
          win(10080, 45, "Ultra", "normal"),
        ],
      }),
    );
    const sidebar = document.querySelector<HTMLElement>(".sidebar")!;
    sidebar.style.width = "220px";
    await waitFrame();
    const visibleRows = [...document.querySelectorAll<HTMLElement>(".usage-meter .usage-row")].filter(
      (el) => getComputedStyle(el).display !== "none",
    );
    expect(visibleRows).toHaveLength(1);
    expect(visibleRows[0].textContent).toContain("97%");
  });

  it("keeps Settings in view and the rest reachable when plugins add more footer buttons than fit", async () => {
    const nativeView = [...WINDOWS.keys()][0] ?? "database";
    const entries = Array.from({ length: 8 }, (_, n) => ({
      id: `tool-${n}`,
      plugin: "builtin-dock",
      slot: "sidebar.footer",
      title: `Tool ${n}`,
      icon: "database",
      panel: { native: nativeView, title: `Tool ${n}`, blocks: [] },
    })) as unknown as PluginEntry[];
    vi.spyOn(api, "plugins").mockResolvedValue({
      plugins: [],
      widgets: [],
      views: [{ view: nativeView, plugin: "builtin-dock" }],
      entries,
      natives: [],
    } as unknown as Awaited<ReturnType<typeof api.plugins>>);
    await loadBundledPlugins();
    await renderShell(null, { running: 12 });
    const sidebar = document.querySelector<HTMLElement>(".sidebar")!;
    const foot = document.querySelector<HTMLElement>(".sidebar-foot")!;
    const icons = foot.querySelector<HTMLElement>(".foot-icons")!;
    const settings = foot.lastElementChild as HTMLButtonElement;
    for (const width of [220, 272]) {
      sidebar.style.width = `${width}px`;
      await waitFrame();
      const rect = settings.getBoundingClientRect();
      expect(rect.right, `Settings at ${width}px`).toBeLessThanOrEqual(foot.getBoundingClientRect().right);
      expect(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)?.closest("button")).toBe(
        settings,
      );
      expect(icons.scrollWidth, `scrolls at ${width}px`).toBeGreaterThan(icons.clientWidth);
    }
    const last = icons.querySelector<HTMLElement>("[aria-label='Tool 7']")!;
    icons.scrollLeft = icons.scrollWidth;
    await waitFrame();
    const box = last.getBoundingClientRect();
    expect(box.right).toBeLessThanOrEqual(icons.getBoundingClientRect().right + 0.5);
    expect(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)?.closest("button")).toBe(last);
  });

  it("shows all four account-wide windows, and only the most urgent one when narrow", async () => {
    await renderShell(
      usageOf({ agent: "pool-windows", windows: [win(60, 12), win(300, 40), win(1440, 22), win(10080, 100)] }),
    );
    const sidebar = document.querySelector<HTMLElement>(".sidebar")!;
    const visible = () =>
      [...document.querySelectorAll<HTMLElement>(".usage-meter .usage-row")].filter(
        (el) => getComputedStyle(el).display !== "none",
      );
    for (const [width, count] of [[440, 4], [360, 4], [320, 4], [220, 1]]) {
      sidebar.style.width = `${width}px`;
      await waitFrame();
      expect(visible(), `balls at ${width}px`).toHaveLength(count);
    }
    expect(visible()[0].textContent).toContain("100%");
  });

  it("stays on the last task's account on the other pages, until that task is closed", async () => {
    const usage = usageOf({ agent: "credit-account", windows: [win(300, 25), win(10080, 60)] });
    const show = await renderShell(usage, { view: { kind: "tokens" } });
    const balls = () => document.querySelectorAll(".usage-ball").length;
    // No task was opened yet: there is no account to show.
    expect(balls()).toBe(0);
    await show({ kind: "task", task: task.id });
    expect(balls()).toBe(2);
    await show({ kind: "tokens" });
    expect(balls()).toBe(2);
    await show({ kind: "automations", project: null, near: null });
    expect(balls()).toBe(2);
    expect(api.accountUsage).toHaveBeenLastCalledWith(task.id, false, false);
    const closed = snapshot(0);
    closed.projects[0].tasks = [];
    await show({ kind: "empty" }, closed);
    expect(balls()).toBe(0);
  });

  it("gives way after the status shortcuts and before the phone and plugin buttons", async () => {
    const widths = async (windows: UsageWindow[]) => {
      await renderShell(usageOf({ agent: "pool-windows", windows }), { running: 12 });
      const sidebar = document.querySelector<HTMLElement>(".sidebar")!;
      const icons = document.querySelector<HTMLElement>(".foot-icons")!;
      const count = (selector: string) =>
        [...document.querySelectorAll<HTMLElement>(selector)].filter((el) => el.offsetWidth > 0).length;
      const seen = [];
      for (let width = 440; width >= 220; width -= 5) {
        sidebar.style.width = `${width}px`;
        await waitFrame();
        const shortcuts = document.querySelector<HTMLElement>(".widget-shortcuts")!.offsetWidth;
        const percents = count(".usage-meter .usage-pct");
        expect(icons.scrollWidth, `buttons cut off at ${width}px`).toBeLessThanOrEqual(icons.clientWidth + 1);
        if (shortcuts > 1) expect(percents, `percentages at ${width}px`).toBe(windows.length);
        seen.push({ balls: count(".usage-meter .usage-ball"), percents });
      }
      return seen;
    };
    const two = await widths([win(300, 84), win(10080, 96)]);
    expect(two[0]).toEqual({ balls: 2, percents: 2 });
    expect(two[two.length - 1]).toEqual({ balls: 2, percents: 0 });
    await act(async () => root?.unmount());
    document.body.innerHTML = "";
    const four = await widths([win(60, 12), win(300, 40), win(1440, 22), win(10080, 100)]);
    expect(four).toContainEqual({ balls: 4, percents: 0 });
    expect(four[four.length - 1].balls).toBe(1);
  });

  it("leaves the task's own account alone from a page where that task isn't on screen", async () => {
    vi.mocked(api.agentAccounts).mockResolvedValue([
      { id: "", source: "default", email: "dev@example.com", signedIn: true, chosen: true },
      { id: "two", source: "duolo", email: "two@example.com", signedIn: true, chosen: false },
    ]);
    const show = await renderShell(usageOf({ agent: "credit-account", windows: [win(300, 25)] }));
    const open = async () => {
      await act(async () => document.querySelector<HTMLElement>(".usage-meter")!.click());
      await waitFrame();
    };
    await open();
    expect(document.querySelector(".usage-task-account")).not.toBeNull();
    await show({ kind: "tokens" });
    expect(document.querySelector(".usage-panel")).toBeNull();
    await open();
    expect(document.querySelector(".usage-panel")).not.toBeNull();
    expect(document.querySelector(".usage-task-account")).toBeNull();
  });

  it("keeps its place while another task's quota is on its way, without letting it be opened", async () => {
    const show = await renderShell(usageOf({ agent: "credit-account", windows: [win(300, 25), win(10080, 60)] }));
    const meter = () => document.querySelector<HTMLButtonElement>(".usage-meter");
    const countAt = () => document.querySelector(".foot-stats")!.getBoundingClientRect().left;
    const before = countAt();
    let answer!: (usage: AccountUsage | null) => void;
    vi.mocked(api.accountUsage).mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const snap = snapshot(1);
    snap.projects[0].tasks.push({ ...task, id: 8, title: "Another task" });
    await show({ kind: "task", task: 8 }, snap);
    expect(meter()!.disabled).toBe(true);
    expect(countAt()).toBe(before);
    await act(async () => answer(usageOf({ agent: "credit-account", windows: [win(300, 70), win(10080, 90)] })));
    expect(meter()!.disabled).toBe(false);
    expect(meter()!.title).toContain("5h 70% · 7d 90%");
    // The next task's agent has no quota: nothing stays behind.
    vi.mocked(api.accountUsage).mockResolvedValue(null);
    await show({ kind: "task", task: task.id }, snap);
    expect(meter()).toBeNull();
  });

  it("renders nothing when the task has no quota data", async () => {
    await renderShell(null);
    expect(document.querySelector(".usage-meter")).toBeNull();
  });

  it("stacks cleanly below ProviderUsageRows without overlapping borders or content", async () => {
    await renderShell(
      usageOf({
        agent: "pool-windows",
        windows: [win(300, 27, "Gemini"), win(10080, 7, "Gemini")],
      }),
      {
        reported: [
          {
            plugin: "custom-provider",
            id: "pool-1",
            title: "Shared GPU Pool",
            windows: [{ minutes: 300, percent: 33, resetsAt: null }],
          },
        ],
      },
    );
    const provider = document.querySelector<HTMLElement>(".provider-usage")!;
    const foot = document.querySelector<HTMLElement>(".sidebar-foot")!;
    expect(foot.querySelector(".usage-meter")).not.toBeNull();
    expect(provider.getBoundingClientRect().bottom).toBeLessThanOrEqual(foot.getBoundingClientRect().top + 0.5);
  });

  it("opens UsagePanel on click and follows mouse drag on .sidebar-resizer without leaving viewport", async () => {
    await renderShell(
      usageOf({
        agent: "pool-windows",
        windows: [win(300, 27, "Claude & GPT"), win(10080, 19, "Claude & GPT")],
      }),
    );
    const sidebar = document.querySelector<HTMLElement>(".sidebar")!;
    const resizer = document.querySelector<HTMLElement>(".sidebar-resizer")!;
    const meter = document.querySelector<HTMLButtonElement>(".usage-meter")!;
    expect(meter.getAttribute("aria-expanded")).toBe("false");
    expect(meter.title).toContain("Claude & GPT 5h 27% · 7d 19%");
    expect(meter.title).toContain("dev@example.com");

    await act(async () => meter.click());
    await waitFrame();
    expect(meter.getAttribute("aria-expanded")).toBe("true");
    const panel = document.querySelector<HTMLElement>(".usage-panel")!;
    expect(panel).not.toBeNull();

    // Drag the 6px sidebar resizer handle from 272px -> 220px -> 440px.
    const startX = resizer.getBoundingClientRect().right - 1;
    const hit = document.elementFromPoint(startX, meter.getBoundingClientRect().top + 10);
    expect(hit).toBe(resizer);
    await act(async () => {
      hit!.dispatchEvent(new MouseEvent("mousedown", { clientX: startX, bubbles: true, cancelable: true }));
    });
    for (const delta of [-52, 168]) {
      await act(async () => {
        window.dispatchEvent(new MouseEvent("mousemove", { clientX: startX + delta, bubbles: true }));
      });
      await waitFrame();
      expect(panel.isConnected).toBe(true);
      const panelRect = panel.getBoundingClientRect();
      const meterRect = meter.getBoundingClientRect();
      expect(panelRect.left).toBeGreaterThanOrEqual(8);
      expect(panelRect.right).toBeLessThanOrEqual(window.innerWidth - 8);
      expect(panelRect.bottom).toBeCloseTo(meterRect.top - 6, 0);
    }
    expect(Math.round(sidebar.getBoundingClientRect().width)).toBe(440);
    await act(async () => {
      window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    });
  });

  it("handles extreme extra spend text at 220px and idle footer (running = 0) cleanly", async () => {
    await renderShell(
      usageOf({
        agent: "spend-account",
        extra: { kind: "spend", currency: "USD", spent: 12345678, limit: 50000000 },
      }),
      { running: 0 },
    );
    const sidebar = document.querySelector<HTMLElement>(".sidebar")!;
    const foot = document.querySelector<HTMLElement>(".sidebar-foot")!;
    const meter = document.querySelector<HTMLElement>(".usage-meter")!;
    sidebar.style.width = "220px";
    await waitFrame();

    expect(meter.scrollWidth).toBeLessThanOrEqual(meter.clientWidth + 1);
    expect(meter.title).toContain("$12,345,678.00 of $50,000,000.00");
    expect(meter.innerText).toContain("$12.35M of $50M");
    const extra = meter.querySelector<HTMLElement>(".usage-extra")!;
    expect(extra.getBoundingClientRect().right).toBeLessThanOrEqual(meter.getBoundingClientRect().right + 0.5);

    const footItems = visibleLeafItems(foot);
    assertNoHorizontalOverlap(footItems, "idle footer @ 220px");
    const rightmost = footItems.reduce((a, b) =>
      a.getBoundingClientRect().right >= b.getBoundingClientRect().right ? a : b,
    );
    expect(rightmost.getBoundingClientRect().right).toBeLessThanOrEqual(foot.getBoundingClientRect().right - 3);
  });

  describe("switching accounts", () => {
    const onConfirm = vi.fn<(spec: ConfirmSpec) => void>();
    const onError = vi.fn();
    /** The panel of a task that started with the first account, while `chosen` is the default now. */
    const open = async (chosen: string, extra: Partial<Task> = {}, writer: Partial<Agent> = {}) => {
      onConfirm.mockReset();
      onError.mockReset();
      vi.spyOn(api, "setTaskAccount").mockResolvedValue();
      vi.spyOn(api, "agentAccounts").mockResolvedValue(
        ["", "/second"].map((id) => ({
          id, source: id ? "duolo" : "default", email: id ? "b@example.com" : "a@example.com", signedIn: true, chosen: id === chosen,
        })) as Awaited<ReturnType<typeof api.agentAccounts>>,
      );
      const usage = usageOf({ agent: "pool-windows", windows: [win(300, 25)] });
      vi.spyOn(api, "agentUsage").mockResolvedValue([usage, { ...usage, account: "/second", email: "b@example.com" }]);
      const show = await renderShell(usage, { onConfirm, onError });
      const snap = snapshot(1);
      snap.projects[0].tasks = [{ ...task, startedAccount: "", ...extra, agents: [{ ...agent, ...writer }] }];
      await show({ kind: "task", task: task.id }, snap);
      await act(async () => document.querySelector<HTMLElement>(".usage-meter")!.click());
      await waitFrame();
    };
    const pick = async (row: number) => {
      await act(async () => document.querySelector<HTMLElement>(".account-picker > button")!.click());
      await act(async () => document.querySelectorAll<HTMLElement>(".account-picker .menu-item")[row].click());
    };

    it("offers a running task on Auto the default chosen since, and nothing when it uses that", async () => {
      await open("/second");
      await pick(0);
      expect(api.setTaskAccount).not.toHaveBeenCalled();
      expect(onConfirm).toHaveBeenCalledTimes(1);
      await onConfirm.mock.calls[0][0].run();
      expect(api.setTaskAccount).toHaveBeenCalledWith(task.id, null, true, { agent: agent.id, account: null, to: "/second", held: null });
    });

    it("saves an account the task already runs with without asking to switch", async () => {
      await open("");
      await pick(0);
      expect(api.setTaskAccount).not.toHaveBeenCalled();
      await pick(1);
      expect(vi.mocked(api.setTaskAccount).mock.calls).toEqual([[task.id, "", false]]);
      expect(onConfirm).not.toHaveBeenCalled();
    });

    it("says that what is typed and not sent is lost before switching", async () => {
      await open("", {}, { inputHeld: true, inputHeldId: 9 });
      await pick(2);
      expect(vi.mocked(api.setTaskAccount).mock.calls).toEqual([[task.id, "/second", false]]);
      const [spec] = onConfirm.mock.calls[0];
      expect(spec.body).toContain("hasn't been sent");
      await spec.run();
      expect(api.setTaskAccount).toHaveBeenLastCalledWith(task.id, "/second", true, { agent: agent.id, account: "/second", to: "/second", held: 9 });
    });

    it("asks before choosing an account for one that waits, which goes on with it at once, when that loses a draft", async () => {
      const accountNote: Task["accountNote"] = { kind: "waiting", seq: 1, agent: "pool-windows", until: null };
      await open("", { accountNote }, { inputHeld: true, inputHeldId: 9 });
      await pick(2);
      expect(api.setTaskAccount).not.toHaveBeenCalled();
      const [spec] = onConfirm.mock.calls[0];
      expect(spec.body).toContain("waiting for usage");
      await spec.run();
      expect(api.setTaskAccount).toHaveBeenCalledWith(task.id, "/second", true, { agent: agent.id, account: null, to: "/second", held: 9 });
    });

    it("doesn't ask about one that waits with nothing to lose", async () => {
      await open("", { accountNote: { kind: "waiting", seq: 1, agent: "pool-windows", until: null } });
      await pick(2);
      expect(vi.mocked(api.setTaskAccount).mock.calls).toEqual([[task.id, "/second", false]]);
      expect(onConfirm).not.toHaveBeenCalled();
    });

    it("names the default just chosen in the task's own choice, also on a host that doesn't tell", async () => {
      await open("");
      vi.spyOn(api, "chooseAccount").mockResolvedValue();
      await act(async () => document.querySelector<HTMLElement>(".usage-other button")!.click());
      await act(async () => document.querySelector<HTMLElement>(".account-picker > button")!.click());
      expect(document.querySelector(".account-picker .menu-item")!.textContent).toContain("b@example.com now");
    });

    it("says when another default couldn't be chosen", async () => {
      await open("");
      vi.spyOn(api, "chooseAccount").mockRejectedValue("gone");
      await act(async () => document.querySelector<HTMLElement>(".usage-other button")!.click());
      expect(onError).toHaveBeenCalledWith("gone");
    });
  });
});
