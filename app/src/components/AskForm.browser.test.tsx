import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import { AskForm } from "./AskForm";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("keeps single choices independent in two chat panes", async () => {
  const pane = document.body.appendChild(document.createElement("div"));
  const root = createRoot(pane);
  const options = ["Red", "Blue"].map((label) => ({ label, description: "" }));
  const questions = [{ header: "", question: "Color?", options, multi: false, other: false, secret: false }];
  const left = vi.fn().mockResolvedValue(true);
  const right = vi.fn().mockResolvedValue(true);
  try {
    act(() => root.render(<><AskForm questions={questions} onSend={left} /><AskForm questions={questions} onSend={right} /></>));
    const radios = [...pane.querySelectorAll<HTMLInputElement>("input[type=radio]")];
    act(() => radios[0].click());
    act(() => radios[3].click());
    expect(radios.map((radio) => radio.checked)).toEqual([true, false, false, true]);
    const buttons = pane.querySelectorAll("button");
    await act(async () => buttons[0].click());
    await act(async () => buttons[1].click());
    expect(left).toHaveBeenCalledWith([{ picked: [0], text: "" }]);
    expect(right).toHaveBeenCalledWith([{ picked: [1], text: "" }]);
  } finally {
    act(() => root.unmount());
    pane.remove();
  }
});
