import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { clearMocks, mockConvertFileSrc, mockIPC } from "@tauri-apps/api/mocks";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import "../styles.css";
import { api, type Agent, type AgentPlugin, type Task } from "../lib/api";
import { dropImages } from "../lib/images";
import { loadPlugins } from "../lib/plugins";
import { onSetupRequest } from "../lib/setup";
import type { Voice } from "../lib/voice";
import { ChatView } from "./ChatView";
import { TaskContext } from "./TaskContext";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
const click = (button: HTMLElement) => act(async () => button.click());
const button = (selector: string) => document.querySelector<HTMLButtonElement>(selector)!;
const options = () => Array.from(document.querySelectorAll<HTMLButtonElement>(".bot-account-options button"));
const error = "Sign-in expired";

beforeEach(async () => {
  mockIPC(() => undefined, { shouldMockEvents: true });
  root = createRoot(document.body.appendChild(document.createElement("div")));
  vi.spyOn(api, "agentPlugins").mockResolvedValue([{ id: "toy", accounts: true } as AgentPlugin]);
  await loadPlugins();
  vi.spyOn(api, "taskActions").mockResolvedValue([]);
  vi.spyOn(api, "taskEvents").mockResolvedValue([
    { task: 7, agent: 1, seq: 1, at: 1, type: "message", speaker: "user", text: "Check the build" },
    { task: 7, agent: 1, seq: 2, at: 2, type: "message", speaker: "agent", text: error },
  ]);
  vi.spyOn(api, "agentAccounts").mockResolvedValue([
    { id: "", email: "first@example.com", chosen: true, source: "default", signedIn: true },
    { id: "second", email: "second@example.com", chosen: false, source: "duolo", signedIn: true },
    { id: "out", email: "out@example.com", chosen: false, source: "duolo", signedIn: false },
  ]);
  vi.spyOn(api, "agentUsage").mockResolvedValue([]);
  vi.spyOn(api, "accountUsage").mockResolvedValue(null);
  vi.spyOn(api, "setTaskAccount").mockResolvedValue();
  vi.spyOn(api, "chooseAccount").mockResolvedValue();
});

afterEach(async () => {
  await act(async () => root.unmount());
  clearMocks();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

async function show(account: string | null, kind = "toy", override: Partial<Task> = {}, diagnostic: string | null = error) {
  const agent = { id: 1, status: "idle", kind, name: "Test", error: diagnostic } as Agent;
  const task = { id: 7, inPlace: true, agents: [agent], account, ...override } as Task;
  const voice = { phase: { kind: "idle" }, ready: false } as Voice;
  const bot = { plans: [], tasks: [], ask: null, projects: 0, onOpenTask: vi.fn() };
  await act(async () => root.render(
    <TaskContext task={task}>
      <div style={{ height: 600, width: 360, display: "flex" }}>
        <ChatView task={task} agent={agent} voice={voice} bot={bot} setVoiceTarget={() => {}} onError={vi.fn()} />
      </div>
    </TaskContext>,
  ));
}

it("sends a home shortcut without taking the message or images being drafted", async () => {
  mockConvertFileSrc("macos");
  vi.mocked(api.taskEvents).mockResolvedValue([]);
  const image = { id: "sketch", mime: "image/png", width: 32, height: 24 };
  vi.spyOn(api, "saveImageFile").mockResolvedValue(image);
  const entry = { id: "check", icon: "eye", title: "Check", body: "", say: "Check progress", send: true };
  vi.spyOn(api, "botHome").mockResolvedValue({
    quick: [entry.id], groups: [{ id: "work", title: "Work", entries: [entry] }],
    patrols: [], wakes: [], patrolledAt: null, askPatrols: false,
  });
  const execute = vi.spyOn(api, "execute").mockResolvedValue({ ok: true });
  await show(null, "toy", {}, null);
  const input = document.querySelector<HTMLTextAreaElement>(".chat-input textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, "My draft");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    dropImages(["sketch.png"]);
  });
  await click(button(".bot-home-chip"));
  expect(execute).toHaveBeenCalledWith({ type: "send_message", task: 7, text: entry.say });
  expect(input.value).toBe("My draft");
  await click(button(".chat-send"));
  expect(execute).toHaveBeenLastCalledWith({ type: "send_message", task: 7, text: "My draft", images: [image] });
});

it("opens from the bot composer or its error, reads lazily and switches only the bot after confirmation", async () => {
  await show(null);
  expect(document.querySelector(".chat-column")!.textContent!.split(error)).toHaveLength(2);
  expect(api.agentAccounts).not.toHaveBeenCalled();
  const tools = button(".chat-input-row .bot-account-picker");
  await click(tools);
  expect(api.agentAccounts).toHaveBeenCalledWith("toy", 7);
  expect(options()[0].getAttribute("aria-pressed")).toBe("true");
  expect(options()[3].disabled).toBe(true);
  await click(options()[2]);
  await click(button(".dialog-actions .btn:not(.primary)"));
  expect(api.setTaskAccount).not.toHaveBeenCalled();
  await click(button(".chat-error button"));
  await click(options()[2]);
  await click(button(".dialog-actions .primary"));
  expect(api.setTaskAccount).toHaveBeenCalledWith(7, "second", true);
  expect(api.chooseAccount).not.toHaveBeenCalled();
  expect(document.querySelector(".bot-accounts")).toBeNull();
});

it.each([[null, 1, ""], ["", 0, null]] as const)("distinguishes a pinned default from Auto starting at %s", async (start, index, target) => {
  await show(start);
  await click(button(".bot-account-picker"));
  await click(options()[index]);
  await click(button(".dialog-actions .primary"));
  expect(api.setTaskAccount).toHaveBeenCalledWith(7, target, true);
});

it("can return a running bot to the new default while it is still on Auto", async () => {
  await show(null, "toy", { startedAccount: "second" });
  await click(button(".bot-account-picker"));
  expect(options()[2].textContent).toContain("In use");
  expect(button(".dialog-actions .primary").disabled).toBe(true);
  await click(options()[0]);
  await click(button(".dialog-actions .primary"));
  expect(api.setTaskAccount).toHaveBeenCalledWith(7, null, true);
});

it("keeps the selection and any restart failure visible when a turn clears the original error", async () => {
  await show(null);
  await click(button(".chat-error button"));
  await click(options()[2]);
  await show(null, "toy", {}, null);
  expect(document.querySelector(".chat-error")).toBeNull();
  expect(options()[2].getAttribute("aria-pressed")).toBe("true");
  vi.mocked(api.setTaskAccount).mockRejectedValueOnce("Restart failed");
  await click(button(".dialog-actions .primary"));
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("Restart failed");
});

it("uses the agent's sign-in even when the quota provider rejects it", async () => {
  vi.mocked(api.agentUsage).mockResolvedValue([
    {
      agent: "toy", account: "", source: "default", email: "", plan: null, renewsAt: null,
      windows: [], extra: null, resetCredits: null, checkedAt: null, problem: "signedOut",
    },
  ]);
  await show("second");
  await click(button(".bot-account-picker"));
  expect(options()[1].disabled).toBe(false);
  await click(options()[0]);
  await click(button(".dialog-actions .primary"));
  expect(api.setTaskAccount).toHaveBeenCalledWith(7, null, true);
});

it("signs in the running account independently of the next launch or quota check", async () => {
  await show("second", "toy", { startedAccount: "", modelControls: { account: "second" } as Task["modelControls"] });
  const setup = vi.fn();
  const off = onSetupRequest(setup);
  try {
    await click(button(".bot-account-picker"));
    expect(options()[1].textContent).toContain("In use");
    expect(options()[2].getAttribute("aria-pressed")).toBe("true");
    await click(button(".bot-account-setup button"));
    expect(setup).toHaveBeenCalledWith({ agent: "toy", account: "" });
    expect(api.accountUsage).not.toHaveBeenCalled();
  } finally {
    off();
  }
});

it("omits the switcher when the adapter exists but its package is disabled", async () => {
  vi.mocked(api.agentPlugins).mockResolvedValue([{ id: "toy", accounts: true, package: "inactive" } as AgentPlugin]);
  await loadPlugins();
  await show(null);
  expect(document.querySelector(".bot-account-picker, .chat-error button")).toBeNull();
});

it("offers setup even when the only account is signed out", async () => {
  vi.mocked(api.agentAccounts).mockResolvedValue([
    { id: "", email: "first@example.com", chosen: true, source: "default", signedIn: false },
  ]);
  await show(null);
  const setup = vi.fn();
  const off = onSetupRequest(setup);
  try {
    await click(button(".bot-account-picker"));
    expect(options()[1].disabled).toBe(true);
    await click(options()[0]);
    expect(button(".dialog-actions .primary").disabled).toBe(true);
    await click(button(".bot-account-setup button"));
    expect(setup).toHaveBeenCalledWith({ agent: "toy", account: "" });
    await click(button(".bot-account-picker"));
    await click(button(".bot-account-setup button:last-child"));
    expect(setup).toHaveBeenCalledWith({ agent: "toy", account: "new" });
    expect(api.setTaskAccount).not.toHaveBeenCalled();
  } finally {
    off();
  }
});

it("keeps failed switches visible and offers sign-in for the active account", async () => {
  await show("second");
  const setup = vi.fn();
  const off = onSetupRequest(setup);
  try {
    vi.mocked(api.setTaskAccount).mockRejectedValueOnce("Account unavailable");
    await click(button(".bot-account-picker"));
    await click(options()[1]);
    await click(button(".dialog-actions .primary"));
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("Account unavailable");
    await click(button(".bot-account-setup button"));
    expect(setup).toHaveBeenCalledWith({ agent: "toy", account: "second" });
  } finally {
    off();
  }
});

it("omits both entry points for agents without account support", async () => {
  await show(null, "other");
  expect(document.querySelector(".bot-account-picker, .chat-error button")).toBeNull();
});
