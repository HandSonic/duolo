/**
 * Stands in for Tauri in a browser. Everything the UI calls its backend through (`invoke`, `listen`, `Channel`,
 * `convertFileSrc`, the dialogs) ends at `window.__TAURI_INTERNALS__`; here that is an object which asks the server over
 * the page's WebSocket. The rest of the UI is the desktop's, unchanged.
 */
import type { Appearance, Check } from "../lib/api";
import { Connection, problem, type State } from "./connection";
import { ABSENT, chosenLook, HERE } from "./here";
import { pickFiles, type PickOptions } from "./picker";

type Args = Record<string, any>;
interface Listener {
  id: number;
  handler: number;
}

const callbacks = new Map<number, { run(data: unknown): void; once: boolean }>();
const listeners = new Map<string, Listener[]>();
/** Where each terminal's output goes. After a lost connection `lib/terminals.ts` asks for its terminals again. */
const outputs = new Map<string, (bytes: ArrayBuffer) => void>();
const clones = new Map<number, (progress: unknown) => void>();
let next = 1;

const terminalKey = (p: { task: number; agent: number }) => `${p.task}:${p.agent}`;

/** The largest picture the server takes (`MAX_IMAGE_BYTES` in crates/duolo-engine/src/attachments.rs). */
const MAX_IMAGE = 20 * 1024 * 1024;

/** Fires an event of the backend's. */
export function emitHere(event: string, payload: unknown) {
  for (const { id, handler } of [...(listeners.get(event) ?? [])]) callbacks.get(handler)?.run({ event, id, payload });
}

function bytesOf(base64: string): ArrayBuffer {
  const text = atob(base64);
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
  return bytes.buffer;
}

export function base64Of(bytes: Uint8Array): string {
  let text = "";
  // In parts: all at once is more arguments than a call takes.
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

/** Installs the stand-in and connects. */
export function install(code: string | null, onState: (state: State) => void): Connection {
  const connection = new Connection(code, {
    state: onState,
    notify(method, params) {
      if (method === "terminal") outputs.get(terminalKey(params))?.(bytesOf(params.data));
      else if (method === "terminal-size") {
        window.dispatchEvent(new CustomEvent("duolo:terminal-size", { detail: params }));
      } else if (method === "clone-progress") clones.get(params.id)?.(params.progress);
      else if (method !== "pong") emitHere(method, params);
    },
    again: () => void window.dispatchEvent(new Event("duolo:reconnected")),
  });

  async function invoke(cmd: string, args: Args = {}): Promise<unknown> {
    switch (cmd) {
      case "plugin:event|listen": {
        const listener = { id: next++, handler: args.handler as number };
        listeners.set(args.event, [...(listeners.get(args.event) ?? []), listener]);
        return listener.id;
      }
      case "plugin:event|unlisten":
        return unregister(args.event, args.eventId);
      case "plugin:event|emit":
      case "plugin:event|emit_to":
        return emitHere(args.event, args.payload);
      case "plugin:dialog|open":
        return pickFiles((args.options ?? {}) as PickOptions, connection);
      case "attach": {
        const params = { task: args.task, agent: args.agent, session: args.session ?? null };
        outputs.set(terminalKey(params), (bytes) => args.onData.onmessage(bytes));
        return connection.call(cmd, params, false);
      }
      case "resize":
        // Told again with the terminal once the connection is back.
        return connection.call(cmd, args, false).catch((err) => {
          if (err?.code !== "webOffline") throw err;
        });
      case "appearance":
        return chosenLook((await connection.call(cmd)) as Appearance);
      case "environment":
        // Installing and signing in say what to run on the server (`Setup` in Layer.tsx); an update has no such command.
        return ((await connection.call(cmd, args)) as Check[]).map((check) => ({ ...check, canUpdate: false }));
      case "save_image":
        if ((args as Uint8Array).length > MAX_IMAGE) throw problem("imageTooLarge");
        return connection.call(cmd, { data: base64Of(args as Uint8Array) });
      case "clone_project":
      case "clone_into_group":
      case "clone_repo": {
        const { onProgress, ...params } = args;
        const progress = next++;
        clones.set(progress, (now) => onProgress.onmessage(now));
        return connection.call(cmd, { ...params, progress, page: connection.page }).finally(() => clones.delete(progress));
      }
      case "cancel_clone":
        return connection.call(cmd, { page: connection.page });
    }
    if (cmd in HERE) return HERE[cmd](args, (method) => connection.call(method));
    if (ABSENT.has(cmd) || cmd.startsWith("plugin:")) throw problem("notInBrowser");
    return connection.call(cmd, args);
  }

  function unregister(event: string, id: number) {
    const all = listeners.get(event) ?? [];
    const gone = all.find((l) => l.id === id);
    if (gone) callbacks.delete(gone.handler);
    listeners.set(event, all.filter((l) => l.id !== id));
  }

  const label = { label: "main" };
  Object.assign(window, {
    __TAURI_INTERNALS__: {
      invoke,
      transformCallback(run: (data: unknown) => void, once = false) {
        const id = next++;
        callbacks.set(id, { run: (data) => { if (once) callbacks.delete(id); run?.(data); }, once });
        return id;
      },
      unregisterCallback: (id: number) => callbacks.delete(id),
      convertFileSrc: (path: string, protocol: string) => {
        const kind = protocol.replace("duolo-", "");
        return `${location.origin}/files/${connection.ticket}/${kind}/${encodeURIComponent(path)}`;
      },
      metadata: { currentWindow: label, currentWebview: { ...label, windowLabel: "main" } },
    },
    __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: unregister },
  });
  return connection;
}
