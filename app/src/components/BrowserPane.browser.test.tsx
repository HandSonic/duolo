import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import "../styles.css";
import { api } from "../lib/api";
import { remoteTask, resetHosts } from "../lib/hosts";
import { showsWebPages } from "../lib/platform";
import { openTaskUrl } from "../lib/remoteLinks";
import { browse, closeTab, initialSidePanelState, useSidePanelOnScreen, useSidePanelRequests, type SidePanelState } from "../lib/sidePanel";
import { addressOf, BrowserPane } from "./BrowserPane";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLElement;
let side: SidePanelState;

function Beside({ task, before, settled = true }: { task: number; before?: SidePanelState; settled?: boolean }) {
  const [state, setState] = useState(before ?? initialSidePanelState());
  side = state;
  useSidePanelOnScreen(task, true);
  useSidePanelRequests(task, (req) => req.type === "browse" && setState((s) => browse(s, req.url)));
  return (
    <BrowserPane
      task={task}
      page={state.page ?? null}
      visited={state.visited ?? null}
      hidden={false}
      settled={{ current: settled }}
      onVisited={(visited) => setState((s) => ({ ...s, visited }))}
      onError={() => {}}
    />
  );
}

beforeEach(() => {
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  resetHosts();
  vi.restoreAllMocks();
});

const field = () => host.querySelector<HTMLInputElement>("input")!;
const button = (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
const page = () => host.querySelector("iframe");
const enter = (text: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field(), text);
    field().dispatchEvent(new Event("input", { bubbles: true }));
    host.querySelector("form")!.requestSubmit();
  });

it("knows what address is meant", () => {
  expect(addressOf("3000")).toBe("http://localhost:3000/");
  expect(addressOf(" localhost:5173/a?b ")).toBe("http://localhost:5173/a?b");
  expect(addressOf("127.0.0.1:8000")).toBe("http://127.0.0.1:8000/");
  expect(addressOf("example.com/x")).toBe("https://example.com/x");
  expect(addressOf("http://example.com")).toBe("http://example.com/");
  for (const other of ["", "tauri://localhost", "file:///etc/passwd", "javascript://x", "two words"]) expect(addressOf(other)).toBeNull();
});

it("shows pages, goes back to them, and says why one can't be shown", async () => {
  const refuses = vi.spyOn(api, "refusesFrames").mockResolvedValue(false);
  const outside = vi.spyOn(api, "openUrl").mockResolvedValue(undefined);
  await act(async () => root.render(<Beside task={1} />));
  expect(host.textContent).toContain("Links to localhost");
  await enter("0.0.0.0:3000");
  expect(page()!.src).toBe("http://localhost:3000/");
  // The app's own origin is another one: the page's scripts can't reach it.
  expect(page()!.getAttribute("sandbox")).toContain("allow-scripts");
  expect(page()!.getAttribute("sandbox")).not.toMatch(/top-navigation|popups|modals/);
  refuses.mockResolvedValue(true);
  await enter("example.com");
  expect(page()).toBeNull();
  expect(host.textContent).toContain("example.com doesn't let other apps show it");
  await act(async () => [...host.querySelectorAll("button")].find((b) => b.textContent === "Open in your browser")!.click());
  expect(outside).toHaveBeenCalledWith("https://example.com/");
  refuses.mockRejectedValue("refused");
  await enter("4000");
  expect(host.textContent).toContain("Nothing answers at localhost:4000");
  await enter("example.org");
  expect(page()!.src).toBe("https://example.org/"); // it may answer the webview, through a proxy
  await act(async () => button("Back").click());
  refuses.mockResolvedValue(false);
  await act(async () => button("Reload").click());
  expect(page()!.src).toBe("http://localhost:4000/");
  await act(async () => button("Back").click());
  await act(async () => button("Back").click());
  expect(field().value).toBe("http://0.0.0.0:3000/");
  expect(button("Back").disabled).toBe(true);
});

it("is where the user left it when the task is shown again, and leaves the keyboard to its agent", async () => {
  vi.spyOn(api, "refusesFrames").mockResolvedValue(false);
  await act(async () => root.render(<Beside key="a" task={1} />));
  expect(document.activeElement).toBe(field());
  await act(async () => openTaskUrl(1, "http://localhost:5173/a"));
  await enter("3000");
  const left = side;
  await act(async () => root.render(<Beside key="b" task={1} before={left} settled={false} />));
  expect(page()!.src).toBe("http://localhost:3000/");
  await act(async () => button("Back").click());
  expect(page()!.src).toBe("http://localhost:5173/a");
  // The same link again goes there again.
  await act(async () => openTaskUrl(1, "http://localhost:5173/a"));
  expect(side.visited!.urls).toEqual(["http://localhost:5173/a", "http://localhost:3000/"]);
  await act(async () => root.render(<Beside key="c" task={1} settled={false} />));
  expect(document.activeElement).not.toBe(field());
});

it.runIf(showsWebPages)("opens a task's localhost beside it, through a server's forwarded port, and other links outside", async () => {
  vi.spyOn(api, "refusesFrames").mockResolvedValue(false);
  const outside = vi.spyOn(api, "openUrl").mockResolvedValue(undefined);
  vi.spyOn(api, "hostForward").mockResolvedValue(41234);
  const task = remoteTask("ssh:me@box", 3);
  await openTaskUrl(task, "http://localhost:5173/a");
  expect(outside).toHaveBeenLastCalledWith("http://localhost:41234/a"); // the task isn't on screen
  await act(async () => root.render(<Beside task={task} />));
  await act(async () => openTaskUrl(task, "http://localhost:5173/a"));
  expect(outside).toHaveBeenCalledTimes(1);
  expect(field().value).toBe("http://localhost:5173/a");
  expect(page()!.src).toBe("http://localhost:41234/a");
  expect(side.active).toBe("browser");
  expect(closeTab(side, "browser")).toMatchObject({ page: null, visited: null });
  await act(async () => openTaskUrl(task, "https://example.com/"));
  await act(async () => openTaskUrl(task, "http://localhost:5173/a", true));
  expect(outside).toHaveBeenCalledTimes(3);
});

it("opens the same local address outside the pane for wildcard listener URLs", async () => {
  vi.spyOn(api, "refusesFrames").mockResolvedValue(false);
  const outside = vi.spyOn(api, "openUrl").mockResolvedValue(undefined);
  await act(async () => root.render(<Beside task={1} />));
  for (const address of ["0.0.0.0:3000", "[::]:3000"]) {
    await enter(`${address}/docs?q=1#intro`);
    const target = "http://localhost:3000/docs?q=1#intro";
    expect(page()!.src).toBe(target);
    await act(async () => button("Open in your browser").click());
    expect(outside).toHaveBeenLastCalledWith(target);
  }
});
