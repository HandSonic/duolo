/**
 * Files from the computer the browser runs on: pasted, dropped or chosen. They are sent to the server, and the UI goes
 * on with their paths there, as it does with a path on the desktop.
 */
import { HERE } from "./here";
import { base64Of, emitHere } from "./bridge";
import { problem, type Connection } from "./connection";

/** What fits in one message to the server (`MAX_MESSAGE` in crates/duolo-host/src/web/socket.rs), as base64. */
const LIMIT_MB = 23;

/** Sends files to the server; their paths there. */
export async function upload(files: File[], connection: Connection): Promise<string[]> {
  const paths: string[] = [];
  for (const file of files) {
    if (file.size > LIMIT_MB * 1024 * 1024) throw problem("fileTooLarge", { file: file.name, limit: `${LIMIT_MB} MB` });
    const data = base64Of(new Uint8Array(await file.arrayBuffer()));
    paths.push((await connection.call("save_paste", { name: file.name || "image.png", data })) as string);
  }
  return paths;
}

let sending: Connection | null = null;
export const uploadHere = (files: File[]) => (sending ? upload(files, sending) : Promise.reject(problem("webOffline")));

/** Follows pastes and drops on the page. `onError` shows what went wrong. */
export function followFiles(connection: Connection, onError: (err: unknown) => void) {
  sending = connection;
  // The terminal asks for the clipboard's files after a paste without text (`pasteFiles` in lib/terminals.ts); a page
  // only sees them in the paste itself.
  let pasted: Promise<string[]> | null = null;
  window.addEventListener(
    "paste",
    (e) => {
      const files = [...(e.clipboardData?.files ?? [])];
      const terminal = e.target instanceof Element && e.target.closest(".xterm");
      pasted = null;
      if (files.length === 0 || !terminal) return;
      pasted = upload(files, connection).catch((err) => {
        onError(err);
        return [];
      });
    },
    true,
  );
  HERE.clipboard_paths = async () => {
    const paths = (await pasted) ?? [];
    pasted = null;
    return paths;
  };

  // As Tauri's drag events, whose positions are in the screen's pixels.
  const position = (e: DragEvent) => ({ x: e.clientX * devicePixelRatio, y: e.clientY * devicePixelRatio });
  const carriesFiles = (e: DragEvent) => !!e.dataTransfer?.types.includes("Files");
  let inside = false;
  window.addEventListener("dragover", (e) => {
    if (!carriesFiles(e)) return;
    e.preventDefault();
    emitHere(inside ? "tauri://drag-over" : "tauri://drag-enter", { position: position(e), paths: [] });
    inside = true;
  });
  window.addEventListener("dragleave", (e) => {
    if (!inside || e.relatedTarget) return;
    inside = false;
    emitHere("tauri://drag-leave", null);
  });
  window.addEventListener("drop", (e) => {
    if (!carriesFiles(e)) return;
    e.preventDefault();
    inside = false;
    emitHere("tauri://drag-leave", null);
    // Other files are pasted into a terminal; a folder can't be handed over, and the server's own are picked there.
    const files = [...(e.dataTransfer?.files ?? [])];
    const images = files.filter((file) => /^image\/(png|jpeg|webp|gif)$/.test(file.type));
    if (images.length < files.length) onError(problem("dropOnlyImages"));
    if (images.length === 0) return;
    const at = position(e);
    upload(images, connection).then((paths) => emitHere("tauri://drag-drop", { position: at, paths }), onError);
  });
}
