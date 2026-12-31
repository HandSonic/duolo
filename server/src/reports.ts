// Error reports and diagnostic bundles from Duolo's apps (docs/error-reporting.md).
//
// - `POST /v1/reports`: what went wrong, sent by itself, without anything of the user's: only the fields below, or the
//   whole request is refused. Not tied to an account, a device or an address; kept REPORT_DAYS.
// - `POST /v1/diagnostics`: logs a user looked through and chose to send. Gets a number to quote and a key to delete
//   it with; kept DIAGNOSTIC_DAYS.
// - `GET /v1/reports/groups`, `/v1/reports/groups/:id`, `/v1/diagnostics/:id`: for the developers, with
//   REPORTS_ADMIN_TOKEN.
//
// Neither request is logged: with its time and address the log would say who sent what.

import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";

import { postWebhook, type ErrorAlert, type Tally } from "./alert.js";
import { RateLimiter } from "./push.js";

export interface ReportsConfig {
  /** Opens the developers' endpoints; empty leaves them closed. */
  adminToken: string;
  /** Told about errors never seen before and ones suddenly common: see alert.ts. Empty: nobody is. */
  webhookUrl: string;
  /** Signs what goes to a Feishu bot that checks signatures. */
  webhookSecret: string;
}

export const REPORT_DAYS = 30;
export const DIAGNOSTIC_DAYS = 14;
/** Reports in one request. */
const MAX_REPORTS = 20;
const REPORT_BODY = 512 * 1024;
/** The bundle itself is at most 1 MB (duolo-host diagnostics.rs); the rest is JSON's escapes. */
const BUNDLE_BODY = 3 * 1024 * 1024;
const BUNDLE_CHARS = 1.5 * 1024 * 1024;
/** Requests from one address, held in memory only. */
const REPORT_LIMIT = 30;
const BUNDLE_LIMIT = 10;
const LIMIT_WINDOW_MS = 60 * 60 * 1000;
/** An error is suddenly common at this many reports within an hour, and SPIKE_TIMES its hourly average of the last day. */
const SPIKE_MIN = 20;
const SPIKE_TIMES = 5;
/** Alerts sent an hour at most: a bad release has many new errors at once. */
const ALERT_LIMIT = 20;

export const REPORTS_SCHEMA = `
create table if not exists error_group (
  id text primary key,
  kind text not null,
  title text not null,
  first_seen timestamptz not null default now(),
  last_seen timestamptz not null default now(),
  alerted_at timestamptz
);
create index if not exists error_group_last_seen on error_group (last_seen);

create table if not exists error_report (
  id bigint generated always as identity primary key,
  group_id text not null references error_group (id) on delete cascade,
  -- The UTC day the sender recorded.
  day date not null,
  count integer not null,
  record jsonb not null,
  received_at timestamptz not null default now()
);
create index if not exists error_report_group on error_report (group_id, received_at);
create index if not exists error_report_received on error_report (received_at);

-- An alert remains pending until the webhook accepts it. A worker leases it for a bounded time.
create table if not exists error_alert (
  group_id text primary key references error_group(id) on delete cascade,
  report_id bigint not null references error_report(id) on delete cascade,
  spiking boolean not null,
  attempts integer not null default 0,
  retry_at timestamptz not null default now()
);
create index if not exists error_alert_due on error_alert (retry_at);

create table if not exists diagnostic (
  id text primary key,
  -- SHA-256 of the key that deletes it.
  delete_hash text not null,
  body text not null,
  created_at timestamptz not null default now()
);
create index if not exists diagnostic_created on diagnostic (created_at);
`;

/** A name out of source code: no spaces between words, no slashes. */
const action = z.string().regex(/^[A-Za-z][\w.:-]{0,79}$/);
/** A word or number the app itself chose, such as an agent's version: no spaces, no slashes. */
const fact = z.string().regex(/^[\w.:+-]{1,40}$/);
const symbol = z.string().min(1).max(200);
const fileName = z.string().min(1).max(200).regex(/^[^/\\]*$/);
const position = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const frames = z
  .array(z.object({ module: fileName.optional(), offset: position.optional(), name: symbol.optional() }).strict())
  .max(64);
const uiFrames = z.array(z.object({ name: symbol.optional(), file: fileName, line: position, column: position }).strict()).max(64);

const common = {
  version: z.string().regex(/^\d[\w.+-]{0,39}$/),
  os: z.enum(["macos", "windows", "linux", "ios", "android"]),
  // `15.2`, `ubuntu 22.04`: a number, or a Linux distribution's ID and number. Older apps send none.
  system: z.string().regex(/^(?:[a-z][a-z0-9._-]{0,29}(?: \d[\d.]{0,19})?|\d[\d.]{0,19})$/).optional(),
  arch: z.string().regex(/^\w{1,20}$/),
  program: z.enum(["app", "cli", "serve", "phone"]),
  actions: z.array(action).max(20).optional(),
  // Older clients omit the diagnostic fields.
  facts: z.record(action, fact).refine((facts) => Object.keys(facts).length <= 16).optional(),
};

export const Record = z.discriminatedUnion("kind", [
  z.object({ ...common, kind: z.literal("panic"), at: symbol, message: symbol.optional(), frames }).strict(),
  z
    .object({
      ...common,
      kind: z.literal("ui"),
      source: z.enum(["uncaught", "unhandled", "window", "pane", "plugin"]),
      name: symbol,
      frames: uiFrames,
      components: uiFrames.optional(),
    })
    .strict(),
  z.object({ ...common, kind: z.literal("failure"), name: action, code: action, cause: action.optional() }).strict(),
  z.object({ ...common, kind: z.literal("native"), exception: symbol, frames }).strict(),
  z.object({ ...common, kind: z.literal("unclean_exit") }).strict(),
]);
export type Record = z.infer<typeof Record>;

const Report = z
  .object({ day: z.string().date(), count: z.number().int().min(1).max(1_000_000), record: Record })
  .strict();
const Reports = z.object({ reports: z.array(Report).min(1).max(MAX_REPORTS) }).strict();
const Bundle = z.object({ body: z.string().min(1).max(BUNDLE_CHARS) }).strict();

type Group = { id: string; title: string };

/**
 * What makes two reports the same error, and what to call it. Builds differ in addresses and in where minified code
 * sits, so those tell errors apart only where nothing better does, within a version and system.
 */
export function groupOf(record: Record, failureVersion: 1 | 2 = 2): Group {
  const build = `${record.version} ${record.os} ${record.arch}`;
  const [key, title]: [unknown[], string] = (() => {
    switch (record.kind) {
      case "panic":
        // Without the line: code above moves it from version to version. The system's error number (`os error 32`)
        // says too little to go without it.
        return [
          [
            record.at.replace(/:\d+:\d+$/, ""),
            record.message ?? "",
            record.message && !/^os error -?\d+$/.test(record.message) ? "" : record.at,
          ],
          `panic at ${record.at}${record.message ? `: ${record.message}` : ""}`,
        ];
      case "ui": {
        // More than the top one, which may be a library's or the system's that many errors end in.
        const places = record.frames.slice(0, 4).map((f) => `${f.name ?? ""} ${f.file}:${f.line}:${f.column}`.trim());
        return [[record.source, record.name, record.version, places], `${record.name} (${record.source}) at ${places[0] ?? "?"}`];
      }
      case "failure": {
        const what = [record.code, record.cause].filter(Boolean).join(" ");
        if (failureVersion === 1) return [[record.name, what], `${record.name}: ${what}`];
        // Give even a new failure without facts a distinct key from the legacy grouping rule.
        const fields = ["agent", "reason", "stage", "host", "doing", "exit", "method", "os_error", "command"];
        if (!record.cause) fields.push("site");
        const details = fields.flatMap((field) => record.facts?.[field] ? [`${field}=${record.facts[field]}`] : []);
        return [[failureVersion, record.name, what, ...details], [`${record.name}: ${what}`, ...details].join(" ")];
      }
      case "native": {
        // The system's own frames on top say how it ended, not where it went wrong.
        const own = record.frames.find((f) => /^duolo/i.test(f.module ?? "")) ?? record.frames[0];
        const place = own ? `${own.module ?? "?"}+0x${(own.offset ?? 0).toString(16)}` : "?";
        return [[record.exception, build, place], `${record.exception} at ${place} (${build})`];
      }
      case "unclean_exit":
        return [[record.os], `ended without quitting (${record.os})`];
    }
  })();
  const id = createHash("sha256").update(JSON.stringify([record.kind, ...key])).digest("hex").slice(0, 16);
  return { id, title: title.slice(0, 300) };
}

/** Keep a known failure's history and alert cooldown together until its group expires. Resolve the
 * whole batch before sorting so different samples of the same legacy failure lock the same group. */
async function groupReports(db: PoolClient, reports: z.infer<typeof Report>[]) {
  const legacy = reports.map(({ record }) => record.kind === "failure" ? groupOf(record, 1) : undefined);
  const ids = legacy.flatMap(group => group ? [group.id] : []);
  const known = new Set<string>();
  if (ids.length) {
    const { rows } = await db.query("select id from error_group where id = any($1::text[])", [ids]);
    for (const row of rows) known.add(row.id);
  }
  return reports.map((report, i) => {
    const old = legacy[i];
    const group = old && known.has(old.id) ? old : groupOf(report.record);
    return { report, group };
  }).sort((a, b) => a.group.id.localeCompare(b.group.id));
}

/** Errors a user was told about and can act on (no network, not a git repository) and ends that may be a power cut:
 * counted, never alerted about. */
function worthAlert(record: Record) {
  return record.kind !== "unclean_exit" && !(record.kind === "failure" && record.code !== "internal");
}

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const same = (a: string, b: string) => timingSafeEqual(Buffer.from(hash(a)), Buffer.from(hash(b)));

/** Easy to read out and type: no letters or digits that look alike. */
function bundleId() {
  const letters = "23456789ABCDEFGHJKMNPQRSTVWXYZ";
  return `D-${Array.from({ length: 10 }, () => letters[randomInt(letters.length)]).join("")}`;
}

export type Alert = (alert: ErrorAlert) => Promise<unknown>;

export function registerReports(
  app: FastifyInstance,
  pool: Pool,
  config: ReportsConfig,
  alert: Alert = (error) => postWebhook({ url: config.webhookUrl, secret: config.webhookSecret }, error),
) {
  const reportLimit = new RateLimiter(REPORT_LIMIT, LIMIT_WINDOW_MS);
  const bundleLimit = new RateLimiter(BUNDLE_LIMIT, LIMIT_WINDOW_MS);
  const alertLimit = new RateLimiter(ALERT_LIMIT, LIMIT_WINDOW_MS);
  const quiet = { logLevel: "silent" as const };

  /** Refuses an address over its limit before its body is read. */
  const limited = (limit: RateLimiter) => async (request: FastifyRequest, reply: FastifyReply) => {
    if (limit.allow(request.ip)) return;
    return reply.header("Retry-After", limit.retryAfter(request.ip)).status(429).send({ error: "rateLimited" });
  };
  const developer = async (request: FastifyRequest, reply: FastifyReply) => {
    const token = /^Bearer (.+)$/.exec(request.headers.authorization ?? "")?.[1];
    if (config.adminToken && token && same(token, config.adminToken)) return;
    return reply.status(404).send({ error: "notFound" });
  };

  async function store(db: PoolClient, report: z.infer<typeof Report>, group: Group) {
    const { record, day, count } = report;
    const { rows } = await db.query(
      `insert into error_group (id, kind, title) values ($1, $2, $3)
       on conflict (id) do update set last_seen = now()
       returning (xmax = 0) as created, (alerted_at is null or alerted_at < now() - interval '1 day') as eligible`,
      [group.id, record.kind, group.title],
    );
    const inserted = await db.query(
      "insert into error_report (group_id, day, count, record) values ($1, $2, $3, $4) returning id",
      [group.id, day, count, JSON.stringify(record)],
    );
    if (!config.webhookUrl || !worthAlert(record) || !rows[0].eligible) return;
    const created = rows[0].created as boolean;
    // Another occurrence can also wake a pending retry. Its lease still enforces the backoff.
    if (!created && !(await spiking(db, group.id))) return group.id;
    await db.query(
      "insert into error_alert (group_id, report_id, spiking) values ($1, $2, $3) on conflict do nothing",
      [group.id, inserted.rows[0].id, !created],
    );
    return group.id;
  }

  const inFlight = new Set<Promise<void>>();
  async function deliver(id: string) {
    // Do not reserve an alert when the local quota is spent. Another instance can still send it.
    if (alertLimit.retryAfter("all") > 0) return;
    const { rows } = await pool.query(
      `update error_alert a set retry_at = now() + interval '2 minutes', attempts = attempts + 1
       from error_group g, error_report r
       where a.group_id = $1 and a.group_id = g.id and a.report_id = r.id and a.retry_at <= now()
       returning a.report_id, a.attempts, a.spiking, g.title, g.first_seen, r.record, r.count, r.received_at,
                 to_char(r.day, 'YYYY-MM-DD') as day`,
      [id],
    );
    const row = rows[0];
    if (!row) return;
    const retry = async (seconds: number) => {
      await pool.query(
        "update error_alert set retry_at = now() + make_interval(secs => $4) where group_id = $1 and report_id = $2 and attempts = $3",
        [id, row.report_id, row.attempts, seconds],
      );
    };
    if (!alertLimit.allow("all")) return retry(Math.max(1, alertLimit.retryAfter("all")));
    const error = {
      id, spiking: row.spiking, title: row.title, record: row.record, day: row.day, count: row.count,
      firstSeen: row.first_seen, receivedAt: row.received_at, recent: await recent(id),
    };
    // Never make a client resend an accepted batch because delivery to the bot failed.
    const send = async () => {
      try {
        await alert(error);
      } catch {
        app.log.warn({ id, attempt: row.attempts }, "error alert not delivered");
        await retry(Math.min(3600, 30 * 2 ** Math.min(7, row.attempts - 1)));
        return;
      }
      // Match store's lock order. A concurrent spike can try to enqueue while we acknowledge this alert.
      await pool.query(
        `with locked as (
           select id from error_group where id = $1 for no key update
         ), sent as (
           delete from error_alert a using locked g
           where a.group_id = g.id and a.report_id = $2 and a.attempts = $3 returning a.group_id
         ) update error_group set alerted_at = now() where id in (select group_id from sent)`,
        [id, row.report_id, row.attempts],
      );
    };
    const job = send().catch(() => app.log.warn({ id }, "could not update alert delivery"));
    inFlight.add(job);
    void job.finally(() => inFlight.delete(job));
  }

  async function retryAlerts() {
    if (alertLimit.retryAfter("all") > 0) return;
    const { rows } = await pool.query("select group_id from error_alert where retry_at <= now() order by retry_at limit $1", [ALERT_LIMIT]);
    for (const row of rows) await deliver(row.group_id);
  }

  if (config.webhookUrl) {
    let running: Promise<void> | undefined;
    const timer = setInterval(() => {
      running ??= retryAlerts().catch(() => app.log.warn("could not retry alerts")).finally(() => { running = undefined; });
    }, 30_000);
    timer.unref();
    app.addHook("onClose", async () => {
      clearInterval(timer);
      await running;
      await Promise.allSettled(inFlight);
    });
  }

  async function recent(id: string): Promise<ErrorAlert["recent"]> {
    const { rows } = await pool.query(
      `select concat_ws(' ', record->>'os', record->>'system') as os, record->>'version' as version, count(*)::int as reports, sum(count)::float8 as times
       from error_report where group_id = $1 and received_at > now() - interval '1 day' group by 1, 2`,
      [id],
    );
    const by = (key: "os" | "version"): Tally => {
      const sums = new Map<string, number>();
      for (const row of rows) sums.set(row[key], (sums.get(row[key]) ?? 0) + row.reports);
      return [...sums].sort((a, b) => b[1] - a[1]);
    };
    const total = (key: "reports" | "times") => rows.reduce((sum, row) => sum + row[key], 0) as number;
    return { reports: total("reports"), times: total("times"), systems: by("os"), versions: by("version") };
  }

  async function spiking(db: PoolClient, id: string) {
    const { rows } = await db.query(
      `select count(*) filter (where received_at > now() - interval '1 hour')::int as hour,
              count(*) filter (where received_at <= now() - interval '1 hour')::int as before
       from error_report where group_id = $1 and received_at > now() - interval '25 hours'`,
      [id],
    );
    const { hour, before } = rows[0] as { hour: number; before: number };
    return hour >= SPIKE_MIN && hour >= SPIKE_TIMES * (before / 24);
  }

  app.post("/v1/reports", { ...quiet, bodyLimit: REPORT_BODY, onRequest: limited(reportLimit) }, async (request, reply) => {
    const input = Reports.safeParse(request.body);
    if (!input.success) return reply.status(400).send({ error: "badRequest" });
    // One transaction per batch, with group rows locked in a consistent order.
    const db = await pool.connect();
    const alerts = new Set<string>();
    try {
      await db.query("begin");
      for (const { report, group } of await groupReports(db, input.data.reports)) {
        const id = await store(db, report, group);
        if (id) alerts.add(id);
      }
      await db.query("commit");
    } catch (err) {
      await db.query("rollback");
      throw err;
    } finally {
      db.release();
    }
    for (const id of alerts) await deliver(id).catch(() => app.log.warn({ id }, "could not claim alert"));
    return { ok: true };
  });

  app.post("/v1/diagnostics", { ...quiet, bodyLimit: BUNDLE_BODY, onRequest: limited(bundleLimit) }, async (request, reply) => {
    const input = Bundle.safeParse(request.body);
    // PostgreSQL's text can't hold a NUL.
    if (!input.success || input.data.body.includes("\0")) return reply.status(400).send({ error: "badRequest" });
    const id = bundleId();
    const key = randomBytes(24).toString("base64url");
    await pool.query("insert into diagnostic (id, delete_hash, body) values ($1, $2, $3)", [id, hash(key), input.data.body]);
    return { id, key };
  });

  app.delete<{ Params: { id: string } }>("/v1/diagnostics/:id", { ...quiet, onRequest: limited(bundleLimit) }, async (request, reply) => {
    const key = request.headers["duolo-key"];
    if (typeof key !== "string") return reply.status(400).send({ error: "badRequest" });
    // One already gone (deleted, expired) is as the user wants it; a wrong key is not told apart.
    await pool.query("delete from diagnostic where id = $1 and delete_hash = $2", [request.params.id, hash(key)]);
    return { ok: true };
  });

  app.get("/v1/reports/groups", { onRequest: developer }, async () => {
    const { rows } = await pool.query(
      `select g.id, g.kind, g.title, g.first_seen, g.last_seen, count(r.id)::int as reports, sum(r.count)::bigint::text as times,
              array_agg(distinct r.record->>'version') as versions, array_agg(distinct r.record->>'os') as systems
       from error_group g join error_report r on r.group_id = g.id
       group by g.id order by reports desc, g.last_seen desc limit 200`,
    );
    return { groups: rows };
  });

  app.get<{ Params: { id: string } }>("/v1/reports/groups/:id", { onRequest: developer }, async (request) => {
    const { rows } = await pool.query(
      "select to_char(day, 'YYYY-MM-DD') as day, count, record, received_at from error_report where group_id = $1 order by received_at desc, id desc limit 50",
      [request.params.id],
    );
    return { reports: rows };
  });

  app.get<{ Params: { id: string } }>("/v1/diagnostics/:id", { onRequest: developer }, async (request, reply) => {
    const { rows } = await pool.query("select body from diagnostic where id = $1", [request.params.id]);
    if (!rows[0]) return reply.status(404).send({ error: "notFound" });
    return reply.type("text/plain; charset=utf-8").send(rows[0].body);
  });
}

/** Deletes what was kept as long as the privacy policy says. */
export async function purgeReports(pool: Pool) {
  await pool.query("delete from error_report where received_at < now() - make_interval(days => $1)", [REPORT_DAYS]);
  await pool.query("delete from error_group g where last_seen < now() - make_interval(days => $1)", [REPORT_DAYS]);
  await pool.query("delete from diagnostic where created_at < now() - make_interval(days => $1)", [DIAGNOSTIC_DAYS]);
}
