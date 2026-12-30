import { act, useLayoutEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import "../styles.css";
import { api, type HostedAction, type HostedResult, type RepoPr } from "../lib/api";
import { HostedReview } from "./HostedReview";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Pr = NonNullable<RepoPr["pr"]>;
const pr: Pr = {
  number: 4, url: "http://localhost:8930/a/b/-/merge_requests/4", title: "Add a field", state: "open", draft: false,
  checks: "pending", forge: "gitlab", head: "aaaa1111", base: "main",
} as Pr;
const thread = (id: string) => ({ id, resolved: false, resolvable: true, outdated: false, notes: [{ author: "alice", body: "Note " + id }] });
const result = (threads: string[]): HostedResult => ({
  people: [], files: null, below: [], above: [], retargeted: [], watching: null, reviewers: [], autoMerge: false, body: "",
  merged: null, log: null, errors: [], checks: [], threads: threads.map(thread),
} as unknown as HostedResult);

let root: Root;
beforeEach(() => {
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

it("keeps the reviewer input focused and usable while suggestions load", async () => {
  let finish!: (value: HostedResult) => void;
  const action = vi.spyOn(api, "hostedReview").mockImplementation((_task, _repo, _pr, what) =>
    what.kind === "people" ? new Promise((resolve) => { finish = resolve; }) : Promise.resolve(result([])));
  await act(async () => render(pr));
  const field = dialog().querySelector<HTMLInputElement>("input[list]")!;
  field.closest("details")!.open = true;
  await act(async () => field.focus());
  expect(action).toHaveBeenLastCalledWith(3, "", pr, { kind: "people" });
  expect(field.matches(":disabled")).toBe(false);
  expect(document.activeElement).toBe(field);
  await act(async () => { field.blur(); field.focus(); });
  expect(action.mock.calls.filter((c) => c[3].kind === "people")).toHaveLength(1);
  await act(async () => finish({ ...result([]), people: [{ login: "alice", name: "A" }] }));
  expect(field.list?.options[0].value).toBe("alice");
});

it("retries failed reviewer suggestions on refocus without hiding other errors", async () => {
  const action = vi.spyOn(api, "hostedReview").mockResolvedValue(result([]));
  await act(async () => render(pr));
  const field = dialog().querySelector<HTMLInputElement>("input[list]")!;
  field.closest("details")!.open = true;
  action.mockRejectedValueOnce("Suggestion lookup failed");
  await act(async () => field.focus());
  expect(dialog().textContent).toContain("Suggestion lookup failed");
  action.mockRejectedValueOnce("Save failed");
  await act(async () => button("Save").click());
  expect(dialog().textContent).toContain("Save failed");
  await act(async () => { field.blur(); field.focus(); });
  expect(dialog().textContent).not.toContain("Suggestion lookup failed");
  expect(dialog().textContent).toContain("Save failed");
  expect(action.mock.calls.filter((c) => c[3].kind === "people")).toHaveLength(2);
});

it("does not add an unfinished reviewer when Enter confirms input method composition", async () => {
  vi.spyOn(api, "hostedReview").mockResolvedValue(result([]));
  await act(async () => render(pr));
  const field = dialog().querySelector<HTMLInputElement>("input[list]")!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "alice");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const enter = (isComposing: boolean) => act(() => {
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing, bubbles: true }));
  });
  enter(true);
  expect(field.isConnected).toBe(true);
  expect(field.value).toBe("alice");
  expect(dialog().textContent).not.toContain("+@alice");
  enter(false);
  expect(dialog().textContent).toContain("+@alice");
});

const render = (shown: Pr) => root.render(
  <HostedReview task={3} repo="" pr={shown} comments={[]} posted={vi.fn()} onDone={vi.fn()} refresh={vi.fn()} />,
);
const dialog = () => document.querySelector<HTMLElement>(".dialog")!;
const button = (text: string) => [...dialog().querySelectorAll("button")].find((b) => b.textContent?.startsWith(text))!;

it("does not send a previous title back when editing a renamed review", async () => {
  const action = vi.spyOn(api, "hostedReview").mockResolvedValue(result([]));
  await act(async () => render(pr));
  const title = () => dialog().querySelector<HTMLInputElement>(".changes-field input")!;
  const renamed = { ...pr, title: "Add two fields" };
  await act(async () => render(renamed));
  expect(title().value).toBe(renamed.title);
  const body = dialog().querySelector<HTMLTextAreaElement>(".changes-field textarea")!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(body, "New description");
    body.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => button("Save").click());
  expect(action).toHaveBeenLastCalledWith(3, "", renamed, {
    kind: "edit", title: undefined, body: "New description", reviewers: [],
  });

  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(title(), "Local title");
    title().dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => render(pr));
  expect(title().value).toBe("Local title");
});

it("stays busy through a merge when the checks finish meanwhile", async () => {
  let merged!: (value: HostedResult) => void;
  const action = vi.spyOn(api, "hostedReview").mockImplementation((_task, _repo, _pr, what: HostedAction) =>
    what.kind === "merge" ? new Promise((resolve) => (merged = resolve)) : Promise.resolve(result([])));
  await act(async () => render(pr));
  await act(async () => button("Merge →").click());
  await act(async () => button("Merge !4").click());
  expect(action).toHaveBeenLastCalledWith(3, "", pr, { kind: "merge", how: "merge", auto: false });
  // The checks finish while the merge is on its way: the dialog reloads, and must not let a second action go out.
  await act(async () => render({ ...pr, checks: "success" }));
  expect(dialog().querySelector<HTMLFieldSetElement>("fieldset.hosted-body")!.disabled).toBe(true);
  expect(dialog().textContent).toContain("Please wait");
  await act(async () => merged(result([])));
  expect(dialog().textContent).not.toContain("Please wait");
  expect(action.mock.calls.filter((c) => c[3].kind === "merge")).toHaveLength(1);
});

it("withdraws the merge confirmation when a review becomes a draft or has conflicts", async () => {
  vi.spyOn(api, "hostedReview").mockResolvedValue(result([]));
  let offered = false;
  function Review({ shown }: { shown: Pr }) {
    // Check the first render of the new state, before effects can clear the previous confirmation.
    useLayoutEffect(() => { offered = !!button("Merge !4"); });
    return <HostedReview task={3} repo="" pr={shown} comments={[]} posted={vi.fn()} onDone={vi.fn()} refresh={vi.fn()} />;
  }
  const show = (shown: Pr) => act(async () => root.render(<Review shown={shown} />));
  for (const blocked of [{ ...pr, draft: true }, { ...pr, mergeable: "conflicts" as const }]) {
    await show(pr);
    await act(async () => button("Merge →").click());
    expect(button("Merge !4")).toBeTruthy();
    await show(blocked);
    expect(offered).toBe(false);
    expect(button("Merge →")).toBeUndefined();
    expect(button("Merge !4")).toBeUndefined();
    await show(pr);
    expect(button("Merge !4")).toBeUndefined();
  }
});

it("keeps the picked discussions across a reload, dropping those gone", async () => {
  const action = vi.spyOn(api, "hostedReview").mockResolvedValue(result(["a", "b"]));
  await act(async () => render(pr));
  const pick = (id: string) => [...dialog().querySelectorAll<HTMLElement>("details")]
    .find((d) => d.textContent?.includes("Note " + id))!.querySelector<HTMLInputElement>(".check-row input")!;
  act(() => pick("a").click());
  act(() => pick("b").click());
  // The checks finish: the details are read again, and `b` was resolved away on the host meanwhile.
  action.mockResolvedValue(result(["a"]));
  await act(async () => render({ ...pr, checks: "success" }));
  expect(pick("a").checked).toBe(true);
  await act(async () => button("Send feedback to agent").click());
  expect(action).toHaveBeenLastCalledWith(3, "", { ...pr, checks: "success" }, { kind: "fix", ci: false, threads: ["a"], conflicts: false });
});

it("drops a selected discussion once it is resolved, even if it remains listed", async () => {
  const action = vi.spyOn(api, "hostedReview").mockResolvedValue(result(["a", "b"]));
  await act(async () => render(pr));
  const discussions = [...dialog().querySelectorAll<HTMLElement>("details")].filter((d) => d.textContent?.includes("Note "));
  for (const discussion of discussions) act(() => discussion.querySelector<HTMLInputElement>(".check-row input")!.click());
  const updated = result(["a", "b"]);
  updated.threads[0].resolved = true;
  action.mockResolvedValue(updated);
  await act(async () => button("Resolve").click());
  expect(discussions[0].querySelector(".check-row input")).toBeNull();
  expect(discussions[1].querySelector<HTMLInputElement>(".check-row input")!.checked).toBe(true);
  await act(async () => button("Send feedback to agent").click());
  expect(action).toHaveBeenLastCalledWith(3, "", pr, { kind: "fix", ci: false, threads: ["b"], conflicts: false });
  const resolved = result(["a", "b"]);
  for (const thread of resolved.threads) thread.resolved = true;
  action.mockResolvedValue(resolved);
  await act(async () => button("Resolve").click());
  expect(button("Send feedback to agent")).toBeUndefined();
});
