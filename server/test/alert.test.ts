import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, expect, it, vi } from "vitest";

import { postWebhook, webhookBody, type ErrorAlert } from "../src/alert.js";

const FEISHU = "https://open.feishu.cn/open-apis/bot/v2/hook/x";

let server: Server | undefined;
afterEach(() => {
  vi.unstubAllGlobals();
  server?.close();
  server = undefined;
});

const alert: ErrorAlert = {
  id: "0123456789abcdef",
  title: "panic at crates/duolo-core/src/log.rs:12:5: a literal",
  spiking: false,
  record: {
    kind: "panic", version: "0.3.0", os: "macos", system: "15.2", arch: "aarch64", program: "app", at: "crates/duolo-core/src/log.rs:12:5",
    message: "a literal", actions: ["create_task", "attach"], frames: [{ module: "Duolo", offset: 4096, name: "main" }],
  },
  day: "2026-12-26",
  count: 3,
  firstSeen: new Date("2026-12-26T16:30:00Z"),
  recent: { reports: 2, times: 4, systems: [["macos 15.2", 1], ["windows", 1]], versions: [["0.3.0", 2]] },
};

it("sends Feishu a signed card with what is known about the error", () => {
  const now = Date.parse("2023-11-14T22:13:20.999Z");
  const body = webhookBody({ url: FEISHU, secret: "secret" }, alert, now) as { card: { header: object } };
  // The signature as `openssl dgst -sha256 -hmac $'1700000000\nsecret'` of nothing gives it.
  expect(body).toMatchObject({ timestamp: "1700000000", sign: "fiWS2+gh28DOydAv7hzONH/mDn9+b1Y4Y5ivXWXy8vA=", msg_type: "interactive" });
  const text = JSON.stringify(body.card);
  for (const part of [
    "Duolo 新错误", alert.title, "程序崩溃", "桌面应用", "macOS 15.2 · aarch64", "0.3.0", "2023-11-15 06:13:20 北京时间",
    "2026-12-27 00:30:00 北京时间", "2026-12-26 · 3 次", "2 份报告，共 4 次", "macOS 15.2 × 1, Windows × 1", "create_task → attach",
    "Duolo+0x1000 main", alert.id,
  ]) expect(text).toContain(part);
  expect(webhookBody({ url: FEISHU, secret: "" }, alert)).not.toHaveProperty("sign");
});

it("shows the original receipt time, failure context and source location once on a retry", () => {
  const notification: ErrorAlert = {
    ...alert, receivedAt: new Date("2026-12-26T18:00:00Z"),
    title: "command.view_document: internal host=ssh stage=read site=duolo-host.commands:125",
    record: {
      kind: "failure", version: "0.3.0", os: "windows", arch: "x86_64", program: "app",
      name: "command.view_document", code: "internal",
      facts: { site: "duolo-host.commands:125", host: "ssh", stage: "read", os_error: "13" },
    },
  };
  const body = webhookBody({ url: "https://example.com/", secret: "" }, notification, 0) as { text: string };
  expect(body.text).toContain("Received: 2026-12-26 18:00:00 UTC");
  expect(body.text).toContain("Where: duolo-host.commands:125");
  expect(body.text).toContain("With: host=ssh, stage=read, os_error=13");
  expect(body.text.match(/stage=read/g)).toHaveLength(1);
});

it("never lets a report write Feishu's markdown", () => {
  const forged = { ...alert, title: "<at id=all></at> [x](https://example.com)" };
  const tags: string[] = [];
  JSON.stringify(webhookBody({ url: FEISHU, secret: "" }, forged), (key, value) => (key === "tag" && tags.push(value), value));
  expect(new Set(tags)).toEqual(new Set(["plain_text", "div", "hr"]));
});

it("notices that Feishu refused a message, which it answers with 200", async () => {
  const answer = (body: object) => vi.stubGlobal("fetch", async () => Response.json(body));
  answer({ code: 0, msg: "success" });
  await postWebhook({ url: FEISHU, secret: "" }, alert);
  answer({ code: 19021, msg: "sign match fail" });
  await expect(postWebhook({ url: FEISHU, secret: "" }, alert)).rejects.toThrow("19021");
});

it("posts to other webhooks and notices a refusal", async () => {
  const got: string[] = [];
  let status = 200;
  server = createServer((request, response) => {
    request.on("data", (data: Buffer) => got.push(data.toString()));
    request.on("end", () => response.writeHead(status).end("ok"));
  });
  await new Promise<void>((done) => server!.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await postWebhook({ url, secret: "" }, alert);
  const { text } = JSON.parse(got.join("")) as { text: string };
  expect(text).toContain("Duolo: new error\nError: panic at");
  expect(text).toContain("Device: macOS 15.2 · aarch64");
  status = 500;
  await expect(postWebhook({ url, secret: "" }, alert)).rejects.toThrow("500");
});
