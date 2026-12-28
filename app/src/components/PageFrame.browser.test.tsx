import { act, type JSX } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";

import "../styles.css";
import { loadsFromElsewhere, PageFrame } from "./PageFrame";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const page = `${location.origin}/src/components/PageFrame.fixture.html`;

/** Where the page says it is, until it has had the time to go elsewhere. */
async function placesOf(frame: JSX.Element) {
  const places: string[] = [];
  const hear = (e: MessageEvent) => e.data?.pageAt && places.push(e.data.pageAt);
  window.addEventListener("message", hear);
  const host = document.body.appendChild(document.createElement("div"));
  host.style.cssText = "display:flex;flex-direction:column;width:400px;height:300px";
  const root = createRoot(host);
  await act(async () => root.render(frame));
  await expect.poll(() => places.length, { timeout: 3000 }).toBeGreaterThan(0);
  await new Promise((done) => setTimeout(done, 1000));
  const height = host.querySelector("iframe")!.getBoundingClientRect().height;
  await act(async () => root.unmount());
  host.remove();
  window.removeEventListener("message", hear);
  return { places, height };
}

it("shows a page that can't go to another address", async () => {
  // Framed alone it does.
  expect((await placesOf(<iframe src={page} />)).places).toEqual(["own", "elsewhere"]);
  expect(await placesOf(<PageFrame src={page} title={'a "quoted" <name>'} />)).toEqual({ places: ["own"], height: 300 });
});

it("knows a page that needs the internet", () => {
  expect(loadsFromElsewhere('<script src="https://cdn.example.com/a.js"></script>')).toBe(true);
  expect(loadsFromElsewhere("<link rel=stylesheet href=//fonts.example.com/a.css>")).toBe(true);
  expect(loadsFromElsewhere('<script src="./a.js"></script><a href="https://example.com">x</a>')).toBe(false);
});
