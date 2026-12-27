import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, expect, it, vi } from "vitest";

import { postWebhook, webhookBody } from "../src/alert.js";

const FEISHU = "https://open.feishu.cn/open-apis/bot/v2/hook/x";

let server: Server | undefined;
afterEach(() => {
  vi.unstubAllGlobals();
  server?.close();
  server = undefined;
});

it("writes to Feishu in its own format, signed when there is a secret", () => {
  const message = { msg_type: "text", content: { text: "hi" } };
  expect(webhookBody({ url: FEISHU, secret: "" }, "hi")).toEqual(message);
  // The signature as `openssl dgst -sha256 -hmac $'1700000000\nsecret'` of nothing gives it.
  expect(webhookBody({ url: FEISHU, secret: "secret" }, "hi", 1_700_000_000_999)).toEqual({
    timestamp: "1700000000", sign: "fiWS2+gh28DOydAv7hzONH/mDn9+b1Y4Y5ivXWXy8vA=", ...message,
  });
  expect(webhookBody({ url: "https://hooks.slack.com/services/x", secret: "" }, "hi")).toEqual({ text: "hi" });
});

it("notices that Feishu refused a message, which it answers with 200", async () => {
  const answer = (body: object) => vi.stubGlobal("fetch", async () => Response.json(body));
  answer({ code: 0, msg: "success" });
  await postWebhook({ url: FEISHU, secret: "" }, "hi");
  answer({ code: 19021, msg: "sign match fail" });
  await expect(postWebhook({ url: FEISHU, secret: "" }, "hi")).rejects.toThrow("19021");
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
  await postWebhook({ url, secret: "" }, "hi");
  expect(JSON.parse(got.join(""))).toEqual({ text: "hi" });
  status = 500;
  await expect(postWebhook({ url, secret: "" }, "hi")).rejects.toThrow("500");
});
