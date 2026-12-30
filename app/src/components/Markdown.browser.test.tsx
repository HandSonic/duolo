import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { api } from "../lib/api";
import { bindDocuments } from "../lib/documentLinks";
import DocumentMarkdown from "./DocumentMarkdown";
import { Markdown } from "./Markdown";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it.each(["chat", "preview"])("only trims trailing prose from bare URLs in %s", (where) => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const web = vi.spyOn(api, "openUrl").mockResolvedValue(undefined);
  try {
    const text = [
      "[https://example.org/中文](https://example.org/readme)",
      "[https://example.org/café](https://example.org/caf%C3%A9)",
      "https://example.org/copy，查看",
    ].join("\n\n");
    act(() => root.render(where === "chat" ? <Markdown text={text} /> : <DocumentMarkdown text={text} folder="" imageUrl={() => null} />));
    const links = [...host.querySelectorAll("a")];
    links.forEach((link) => link.click());
    expect(web.mock.calls).toEqual([["https://example.org/readme"], ["https://example.org/caf%C3%A9"], ["https://example.org/copy"]]);
    expect(links.map((link) => link.textContent)).toEqual(["https://example.org/中文", "https://example.org/café", "https://example.org/copy"]);
    expect(host.textContent).toContain("https://example.org/copy，查看");
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
  }
});

it("opens chat documents in the current task without navigating the WebView", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const task = { worktree: "/work/task" };
  const onError = vi.fn();
  const unbind = bindDocuments(host, task, onError);
  const open = vi.spyOn(api, "openDocument").mockResolvedValue(undefined);
  const web = vi.spyOn(api, "openUrl").mockResolvedValue(undefined);
  const terminal = vi.spyOn(api, "openTerminal").mockResolvedValue(undefined);
  try {
    const text = [
      "[查看 iOS 效果](/tmp/duolo204-previews/iOS.png)",
      "![Preview](file:///tmp/preview%20one.jpg)",
      "[Page](./dist/index.html)",
      "[Guide](docs/README.md#start)",
      "[![Preview](thumb.png)](full.png)",
      "[Web](https://example.com/)",
      "[Unsupported](javascript:alert)",
      "[Share](file://server/a.png)",
    ].join("\n\n");
    act(() => root.render(<Markdown text={text} />));
    expect(host.querySelector("img")).toBeNull();
    const buttons = host.querySelectorAll("button");
    for (const button of buttons) button.click();
    expect(open.mock.calls).toEqual([
      ["/tmp/duolo204-previews/iOS.png", task], ["/tmp/preview one.jpg", task],
      ["./dist/index.html", task], ["docs/README.md", task],
      ["full.png", task],
    ]);
    expect(host.querySelector("button button, a button")).toBeNull();
    expect(host.querySelectorAll("a")).toHaveLength(1);
    host.querySelector("a")!.click();
    expect(web).toHaveBeenCalledWith("https://example.com/");
    expect(terminal).not.toHaveBeenCalled();
    open.mockRejectedValueOnce("missing");
    buttons[0].click();
    await vi.waitFor(() => expect(onError).toHaveBeenCalledWith("missing"));
  } finally {
    unbind();
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
  }
});

it("keeps heading links distinct when a numbered heading and a duplicate would use the same anchor", async () => {
  const { default: DocumentMarkdown } = await import("./DocumentMarkdown");
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const text = [
    "[First](#usage) [Numbered](#usage-1) [Again](#usage-2) [Last](#usage-1-1)",
    "# Usage", "# Usage-1", "# Usage", "# Usage-1",
  ].join("\n\n");
  try {
    act(() => root.render(<DocumentMarkdown folder="" text={text} imageUrl={() => null} />));
    const headings = [...host.querySelectorAll("h1")];
    const reached: Element[] = [];
    for (const h of headings) h.scrollIntoView = () => reached.push(h);
    for (const button of host.querySelectorAll("button")) button.click();
    expect(headings).toHaveLength(4);
    expect(reached).toEqual(headings);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
