/**
 * Browsers have `navigator.clipboard` only on HTTPS and localhost pages. On one opened over plain HTTP (`--bind`),
 * copying goes the old way, through a selected text field; reading it isn't possible there, and the UI never does.
 */
export function provideClipboard() {
  if (navigator.clipboard) return;
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
}

async function writeText(text: string) {
  const before = document.activeElement;
  const field = document.createElement("textarea");
  field.value = text;
  field.style.cssText = "position: fixed; top: 0; opacity: 0;";
  // In an open dialog, which keeps the focus to itself.
  (before?.closest("[role=dialog], dialog") ?? document.body).append(field);
  try {
    field.select();
    if (!document.execCommand("copy")) throw new DOMException("The browser refused to copy", "NotAllowedError");
  } finally {
    field.remove();
    if (before instanceof HTMLElement) before.focus({ preventScroll: true });
  }
}
