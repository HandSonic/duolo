// Tells the developers something through a chat's incoming webhook (docs/error-reporting.md).

import { createHmac } from "node:crypto";

export interface WebhookConfig {
  /** Empty: nobody is told. */
  url: string;
  /** Feishu's signing secret; empty when the bot doesn't check signatures. */
  secret: string;
}

const FEISHU = ["open.feishu.cn", "open.larksuite.com"];

const isFeishu = (url: string) => FEISHU.includes(new URL(url).hostname);

/** What to post: Feishu's custom bots have a format of their own, others (Slack) take `{ text }`. */
export function webhookBody({ url, secret }: WebhookConfig, text: string, now = Date.now()): object {
  if (!isFeishu(url)) return { text };
  const message = { msg_type: "text", content: { text } };
  if (!secret) return message;
  const timestamp = String(Math.floor(now / 1000));
  // Feishu signs nothing with a key made of the time and the secret.
  const sign = createHmac("sha256", `${timestamp}\n${secret}`).update("").digest("base64");
  return { timestamp, sign, ...message };
}

/** Throws when the message didn't arrive. */
export async function postWebhook(config: WebhookConfig, text: string): Promise<void> {
  const response = await fetch(config.url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(webhookBody(config, text)),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`the webhook answered ${response.status}`);
  if (!isFeishu(config.url)) return;
  // Feishu answers 200 to what it refuses too (a wrong signature, a missing keyword).
  const { code } = (await response.json()) as { code?: number };
  if (code !== 0) throw new Error(`Feishu answered code ${code}`);
}
