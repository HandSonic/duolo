import { afterEach, expect, it, vi } from "vitest";

import { api, type DocumentView } from "./api";
import { bindDocuments, requestDocument } from "./documentLinks";

afterEach(() => vi.restoreAllMocks());

it.each(["another click", "leaving the task"])("ignores a late file error after %s", async (reason) => {
  const host = document.createElement("div");
  const onError = vi.fn();
  const view = vi.fn();
  let fail!: (error: Error) => void;
  const read = vi.spyOn(api, "viewDocument").mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
  const stop = bindDocuments(host, { worktree: "/work" }, onError, undefined, view);
  requestDocument(host, "slow.md");
  if (reason === "another click") {
    const next = { path: "next.md", preview: "markdown" } as DocumentView;
    read.mockResolvedValueOnce(next);
    requestDocument(host, "next.md");
    await vi.waitFor(() => expect(view).toHaveBeenCalledWith(next, undefined));
  } else {
    stop();
  }
  fail(new Error("gone"));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(onError).not.toHaveBeenCalled();
  stop();
});

it("reports the current file error", async () => {
  const host = document.createElement("div");
  const onError = vi.fn();
  const error = new Error("gone");
  vi.spyOn(api, "viewDocument").mockRejectedValueOnce(error);
  const stop = bindDocuments(host, { worktree: "/work" }, onError, undefined, vi.fn());
  requestDocument(host, "missing.md");
  await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(error));
  stop();
});
