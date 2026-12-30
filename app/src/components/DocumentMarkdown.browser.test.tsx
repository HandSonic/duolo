import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import DocumentMarkdown from "./DocumentMarkdown";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it.each(["https://example.org", "guide.md"])("jumps to a named anchor that also links to %s", (href) => {
  const host = document.createElement("div");
  const root = createRoot(host);
  const text = `[Jump](#target)\n\n<a id="target" href="${href}">Destination</a>`;
  try {
    act(() => root.render(<DocumentMarkdown folder="" imageUrl={() => null} text={text} />));
    const [jump, target] = host.querySelectorAll<HTMLElement>("button, a");
    const scroll = vi.spyOn(target, "scrollIntoView");
    jump.click();
    expect(scroll).toHaveBeenCalledWith({ block: "start" });
  } finally {
    act(() => root.unmount());
  }
});
