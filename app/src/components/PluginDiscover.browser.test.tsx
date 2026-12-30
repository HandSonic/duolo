import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { api, type CatalogView } from "../lib/api";
import { PluginDiscover } from "./PluginDiscover";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
const onError = vi.fn();
const view = (name: string): CatalogView => ({
  entries: [{
    id: name, name, version: "1", description: "", author: "", catalog: "", tags: [],
    homepage: null, icon: null, execution: "data", capabilityInfo: [], installed: null,
  }],
  errors: [],
  fetchedAt: 1,
});

beforeEach(async () => {
  vi.useFakeTimers();
  onError.mockClear();
  vi.spyOn(api, "dispatchEnabled").mockResolvedValue(false);
  vi.spyOn(api, "pluginCatalog").mockImplementation(async (query) => view(query || "All"));
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(<PluginDiscover onInstalled={vi.fn()} onError={onError} />));
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const debounce = () => act(async () => { await vi.advanceTimersByTimeAsync(200); });
const search = (value: string) => act(async () => {
  const input = document.querySelector<HTMLInputElement>(".plugin-search input")!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
});
const shown = () => document.querySelector(".plugin-name")?.textContent;

it.each(["result", "error"])("ignores a late %s from a previous catalog search", async (outcome) => {
  let finish!: () => void;
  vi.mocked(api.pluginCatalog).mockImplementationOnce(() => new Promise((resolve, reject) => {
    finish = () => outcome === "result" ? resolve(view("Old")) : reject(new Error("old search"));
  }));
  await debounce();
  await search("New");
  await debounce();
  expect(shown()).toBe("New");
  await act(async () => finish());
  expect(onError).not.toHaveBeenCalled();
  expect(shown()).toBe("New");
});

it("looks up the current search after an install finishes", async () => {
  let finish!: () => void;
  vi.spyOn(api, "pluginAdd").mockImplementation(() => new Promise((resolve) => {
    finish = () => resolve({ id: "All", needsConsent: false });
  }));
  await debounce();
  await act(async () => document.querySelector<HTMLButtonElement>(".plugin-install")!.click());
  await search("New");
  await debounce();
  expect(shown()).toBe("New");
  await act(async () => finish());
  expect(shown()).toBe("New");
});

it("keeps a manual refresh ahead of a previous read for the same query", async () => {
  let finish!: () => void;
  vi.mocked(api.pluginCatalog).mockImplementationOnce(() => new Promise((resolve) => {
    finish = () => resolve(view("Old"));
  }));
  await debounce();
  await act(async () => document.querySelector<HTMLButtonElement>(".plugin-toolbar .icon-btn")!.click());
  expect(api.pluginCatalog).toHaveBeenLastCalledWith("", true);
  await act(async () => finish());
  expect(shown()).toBe("All");
  await search("New");
  expect(shown()).toBeUndefined();
});

it("shows refreshed catalog data for a search made during the download", async () => {
  let version = "cached";
  let finish!: () => void;
  vi.mocked(api.pluginCatalog).mockImplementation(async (query) => view(query + " " + version));
  await debounce();
  vi.mocked(api.pluginCatalog).mockImplementationOnce(() => new Promise((resolve) => {
    finish = () => {
      version = "fresh";
      resolve(view("All fresh"));
    };
  }));
  await act(async () => document.querySelector<HTMLButtonElement>(".plugin-toolbar .icon-btn")!.click());
  await search("New");
  await debounce();
  expect(shown()).toBe("New cached");
  await act(async () => finish());
  expect(api.pluginCatalog).toHaveBeenLastCalledWith("New", false);
  expect(shown()).toBe("New fresh");
});
