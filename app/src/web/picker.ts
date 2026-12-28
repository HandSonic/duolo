/** The system's file dialogs, in a browser: they pick from the server's folders ([`Layer`] draws it). */
import { useSyncExternalStore } from "react";
import type { Connection } from "./connection";

/** The options of `@tauri-apps/plugin-dialog`'s `open` that mean something here. */
export interface PickOptions {
  directory?: boolean;
  multiple?: boolean;
  title?: string;
  defaultPath?: string;
  filters?: { name: string; extensions: string[] }[];
}

export interface Folder {
  path: string;
  parent: string | null;
  folders: string[];
  files: string[];
  more: boolean;
}

export interface Pick {
  options: PickOptions;
  list(path: string | null): Promise<Folder>;
  done(paths: string[] | null): void;
}

let current: Pick | null = null;
const listeners = new Set<() => void>();

function show(pick: Pick | null) {
  current = pick;
  listeners.forEach((notify) => notify());
}

/** What the dialog resolves to: a path, several with `multiple`, or null when it was closed. */
export function pickFiles(options: PickOptions, connection: Connection): Promise<string | string[] | null> {
  current?.done(null);
  return new Promise((resolve) => {
    show({
      options,
      list: (path) => connection.call("list_folder", { path }) as Promise<Folder>,
      done(paths) {
        show(null);
        resolve(options.multiple ? paths : (paths?.[0] ?? null));
      },
    });
  });
}

export const usePick = () =>
  useSyncExternalStore(
    (notify) => {
      listeners.add(notify);
      return () => listeners.delete(notify);
    },
    () => current,
  );
