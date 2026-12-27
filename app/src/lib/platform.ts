// 各个系统的差别：快捷键怎么按、怎么写。
//
// 快捷键统一按 macOS 的写法定义（⌘⇧R、⌥↓），在 Windows / Linux 上换算：
// - ⌘ 换成 Ctrl；
// - ⌘ 加字母的应用快捷键再加上 Shift（⌘N → Ctrl+Shift+N）：Ctrl+字母要留给终端里的 Claude / Codex，
//   和 Windows Terminal、VS Code 终端的习惯一样。⌘Z 不加；数字、方向键、↵ 也不加。
// - ⌥ 换成 Alt，⇧ 换成 Shift，↵ 换成 Enter。

import { convertFileSrc } from "@tauri-apps/api/core";

export const isMac = navigator.userAgent.includes("Mac");
/** The window has macOS's title bar buttons in its top left corner. A browser's page doesn't, on a Mac either. */
export const macWindow = isMac && !__WEB__;
/** Windows: the only system with WSL. */
export const isWindows = navigator.userAgent.includes("Windows");
/**
 * When a terminal gets narrower, the line the cursor is on is reflowed by the terminal itself: Windows' ConPTY sends
 * nothing then and PowerShell doesn't redraw its prompt. Elsewhere the shell redraws that line and xterm leaves it alone.
 * Not when it gets wider: PowerShell keeps writing what the user types from where its prompt ended, in the row the
 * prompt wrapped onto, so that row has to stay where it is. In a browser the terminals are the server's, a Linux one.
 */
export const reflowsCursorLine = !__WEB__ && isWindows;

/**
 * The URL of a file a plugin ships (served by crates/duolo-app/src/plugin_files.rs). Tauri knows how each
 * webview serves custom schemes (`http://<scheme>.localhost/` on Windows, `<scheme>://localhost/` on macOS and
 * Linux), so the base comes from `convertFileSrc`. Only the base: it would encode the `/` between the plugin id
 * and the file as well, and the server splits the path on it.
 */
export function pluginFileUrl(plugin: string, file: string) {
  const path = [plugin, ...file.split("/")].map(encodeURIComponent).join("/");
  return `${convertFileSrc("", "duolo-plugin")}${path}`;
}

/** The URL of an image sent with a message (served by crates/duolo-app/src/image_files.rs). */
export function imageUrl(image: { id: string; mime: string }) {
  const ext = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif" }[image.mime] ?? "";
  return `${convertFileSrc("", "duolo-image")}${encodeURIComponent(image.id)}.${ext}`;
}

/** Where a previewed file is served (crates/duolo-app/src/documents.rs); a page's relative links resolve against it. */
export function previewUrl(token: string, file: string) {
  return `${convertFileSrc("", "duolo-preview")}${[token, ...file.split("/")].map(encodeURIComponent).join("/")}`;
}

/**
 * What a page shown inside Duolo may do. Its scripts run, but it can't leave its frame, and Duolo's commands are only for
 * the app's own origin: never frame one of the app's own addresses with this. Windows' webview hands every frame what
 * calling them takes, so there a page has no origin at all: such calls are turned down, and it can't keep data.
 */
export const pageSandbox = `allow-scripts allow-forms${isWindows ? "" : " allow-same-origin"}`;

/** Web pages can be shown beside a task. Not on Windows: without an origin most sites don't work (see above). Nor in a
 *  browser: the servers agents start are on another computer than `localhost` there. */
export const showsWebPages = !__WEB__ && !isWindows;

/** The voice shortcuts you can pick from, written the macOS way (see crates/duolo-app/src/voice_key.rs). */
export const VOICE_SHORTCUTS = [
  { id: "alt-space", keys: "⌥Space" },
  { id: "ctrl-alt-space", keys: "⌃⌥Space" },
  { id: "mod-shift-space", keys: "⌘⇧Space" },
] as const;

/**
 * The letters ⌘ doesn't add Shift to: undo, save, copy, select all, find and refresh. They work on what is shown, never
 * on a terminal, so there is no Ctrl key of its programs to leave alone, and people expect Ctrl+C to copy. With Shift
 * they would also be the same keys as Duolo's own ⌘⇧F and ⌘⇧R.
 */
const EDIT_KEYS = new Set(["Z", "S", "C", "A", "F", "R"]);

interface Combo {
  cmd: boolean;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  /** 大写字母、数字、↵、↑、↓ 或 Space；只有修饰键时为空。 */
  key: string;
}

function parse(mac: string): Combo {
  const key = mac.replace(/[⌘⌥⇧⌃]/g, "");
  return { cmd: mac.includes("⌘"), ctrl: mac.includes("⌃"), alt: mac.includes("⌥"), shift: mac.includes("⇧"), key };
}

/** 在 Windows / Linux 上实际要按的组合。 */
function pcCombo(mac: string): Combo {
  const c = parse(mac);
  return { ...c, shift: c.shift || (c.cmd && /^[A-Z]$/.test(c.key) && !EDIT_KEYS.has(c.key)) };
}

function pcLabel(mac: string): string {
  const c = pcCombo(mac);
  const key = c.key === "↵" ? "Enter" : c.key;
  return [(c.cmd || c.ctrl) && "Ctrl", c.alt && "Alt", c.shift && "Shift", key].filter(Boolean).join("+");
}

/** Browsers keep these for their own windows and tabs, and a page never hears of them. */
const BROWSERS_OWN = new Set(["⌘N", "⌘T", "⌘W", "⌘Q", "⌘⇧N", "⌘⇧T", "⌘⇧W"]);

/** How a shortcut is written: takes the macOS way, converts it on Windows and Linux. Empty if a browser won't pass it on. */
export function kbd(mac: string): string {
  if (__WEB__ && BROWSERS_OWN.has(mac)) return "";
  return isMac ? mac : pcLabel(mac);
}

/** 把一段文字里的 macOS 快捷键（"显示审阅（⌘⇧R）"）换成当前系统的写法。 */
export function localizeKeys(text: string): string {
  return isMac ? text : text.replace(/[⌘⌥⇧⌃]+(?:Space|[A-Z0-9↵↑↓←→])?/g, pcLabel);
}

const KEY_NAMES: Record<string, string> = {
  "↵": "Enter",
  "↑": "ArrowUp",
  "↓": "ArrowDown",
  "←": "ArrowLeft",
  "→": "ArrowRight",
  Space: " ",
};

/** 按键事件是不是这个快捷键（按 macOS 的写法传）。 */
export function matches(e: KeyboardEvent, mac: string): boolean {
  const c = isMac ? parse(mac) : pcCombo(mac);
  const ctrl = isMac ? c.ctrl : c.ctrl || c.cmd;
  if (e.ctrlKey !== ctrl || e.metaKey !== (isMac && c.cmd) || e.altKey !== c.alt || e.shiftKey !== c.shift) return false;
  const want = KEY_NAMES[c.key] ?? c.key;
  // ⌥ 会改变 e.key（⌥K → ˚），字母和数字按物理键比较。
  if (/^[A-Z]$/.test(want)) return e.code === `Key${want}`;
  if (/^[0-9]$/.test(want)) return e.code === `Digit${want}`;
  return e.key === want;
}

/** ⌘（macOS）或 Ctrl（Windows / Linux）是否按下。 */
export const modKey = (e: KeyboardEvent | MouseEvent) => (isMac ? e.metaKey : e.ctrlKey);

/**
 * Whether the key goes to an input method: ↵ picking a candidate (say, the raw letters of "hello" typed in pinyin
 * mode), Esc dropping the composition. WebKit (macOS, Linux) ends the composition before that key's keydown, so
 * `isComposing` is already false there and only keyCode 229 tells.
 */
export const composing = (e: KeyboardEvent) => e.isComposing || e.keyCode === 229;

/** Match xterm's selection override with macOptionClickForcesSelection enabled. */
export const forcesTerminalSelection = (e: Pick<MouseEvent, "altKey" | "shiftKey">) => (isMac ? e.altKey : e.shiftKey);
