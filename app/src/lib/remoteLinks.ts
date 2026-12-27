/**
 * What opens differently for a task on an SSH server (docs/design/ssh-host.md): its `localhost` isn't this computer's,
 * and its folders aren't in this computer's file manager.
 */
import { api, type Snapshot } from "./api";
import { allTasks, isLive } from "./format";
import { taskOn } from "./hosts";
import { showsWebPages } from "./platform";
import { browseBeside } from "./sidePanel";

export const isSsh = (host: string | undefined | null): host is string => !!host?.startsWith("ssh:");

/** How many running agents end with Duolo: those on a server go on without it. */
export const endingWithDuolo = (snap: Snapshot | null) =>
  allTasks(snap)
    .filter((task) => !isSsh(task.host))
    .flatMap((task) => task.agents)
    .filter((agent) => isLive(agent.status)).length;

const LOCAL = new Set(["localhost", "127.0.0.1", "0.0.0.0", "[::1]", "[::]"]);

/** The port of a link to this very machine; null for any other. */
export function localPort(url: string): number | null {
  try {
    const { protocol, hostname, port } = new URL(url);
    if (!LOCAL.has(hostname) || (protocol !== "http:" && protocol !== "https:")) return null;
    return Number(port) || (protocol === "https:" ? 443 : 80);
  } catch {
    return null;
  }
}

/** Where a link from a task leads from here: one to `localhost` on a server, through a forwarded port. */
export async function reachableUrl(task: number, url: string): Promise<string> {
  const host = taskOn(task)?.host;
  const port = isSsh(host) ? localPort(url) : null;
  if (!isSsh(host) || port === null) return url;
  const near = await api.hostForward(host, port);
  const link = new URL(url);
  // The name is kept where it works here too: a dev server may check it.
  if (link.hostname !== "127.0.0.1") link.hostname = "localhost";
  link.port = String(near);
  return link.href;
}

/** Opens a link from a task: a page of a server on the task's own machine beside it, any other (or `outside`) in the
 * browser. */
export async function openTaskUrl(task: number, url: string, outside = false): Promise<void> {
  if (!outside && showsWebPages && localPort(url) !== null && browseBeside(task, url)) return;
  return api.openUrl(await reachableUrl(task, url));
}
