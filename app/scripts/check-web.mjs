// Checks the browser's half of the UI (docs/design/web-client.md). Run by `pnpm build`.
//
// 1. Every command the UI asks its backend for is answered in a browser: by the server (crates/duolo-host/src/viewer.rs),
//    by the page itself (`HERE` in src/web/here.ts), or listed there as absent (`ABSENT`). One nobody thought of would
//    only fail once somebody clicks it.
// 2. After a build (`check-web.mjs dist`): the desktop's bundle holds nothing of it.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const at = (path) => fileURLToPath(new URL(path, import.meta.url));
let problems = 0;
const problem = (text) => {
  problems++;
  console.error(text);
};

if (process.argv[2] === "dist") {
  const assets = at("../dist/assets/");
  for (const name of readdirSync(assets)) {
    if (readFileSync(join(assets, name), "utf8").includes("duolo.web.")) problem(`dist/assets/${name} holds the browser's code`);
  }
} else {
  function* sources(dir) {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) {
        if (name !== "web") yield* sources(path);
      } else if (/\.tsx?$/.test(name) && !name.includes(".test.")) yield path;
    }
  }
  const used = new Set();
  for (const path of sources(at("../src/"))) {
    const calls = /\b(?:invoke|call|invokeLocal|hostCall)(?:<(?:[^<>()]|<[^<>]*>)*>)?\(\s*"([a-z_]+)"/g;
    for (const m of readFileSync(path, "utf8").matchAll(calls)) used.add(m[1]);
  }
  const viewer = readFileSync(at("../../crates/duolo-host/src/viewer.rs"), "utf8");
  const list = (name) => {
    const body = viewer.match(new RegExp(`const ${name}: &\\[&str\\] = &\\[([^\\]]*)\\]`));
    return body ? [...body[1].matchAll(/"([a-z_]+)"/g)].map((m) => m[1]) : [];
  };
  const own = [...viewer.slice(viewer.indexOf("host_commands! {")).matchAll(/^ {4}fn ([a-z_]+)\(/gm)].map((m) => m[1]);
  // Answered on the connection itself (`handle_viewer` in serve.rs).
  const direct = ["snapshot", "attach", "resize", "write", "clone_project", "clone_into_group", "clone_repo", "cancel_clone"];
  const server = new Set([...list("ALLOWED"), ...own, ...direct]);
  const here = readFileSync(at("../src/web/here.ts"), "utf8");
  const [answers, rest] = here.split("export const ABSENT");
  const local = new Set([...answers.slice(answers.indexOf("export const HERE")).matchAll(/^ {2}([a-z_]+):/gm)].map((m) => m[1]));
  const absent = new Set([...rest.matchAll(/"([a-z_]+)"/g)].map((m) => m[1]));
  if (server.size < 50 || local.size < 20 || absent.size < 20) problem("check-web.mjs can't read its lists any more");
  for (const name of [...used].sort()) {
    const places = [server, local, absent].filter((set) => set.has(name)).length;
    if (places === 0) problem(`${name}: not answered in a browser: add it to viewer.rs, or to HERE or ABSENT in src/web/here.ts`);
    if (places > 1) problem(`${name}: in more than one of viewer.rs, HERE and ABSENT`);
  }
  for (const name of [...local, ...absent]) if (!used.has(name)) problem(`src/web/here.ts: ${name} isn't used by the UI`);
  if (problems === 0) console.log(`web: ${used.size} commands are accounted for`);
}
if (problems > 0) process.exit(1);
