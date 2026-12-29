/**
 * The browser's entry (web.html, docs/design/web-client.md): signs in and connects, with a stand-in for Tauri, then
 * starts the same UI as the desktop's.
 */
import "../lib/compat";
import { StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";

import { I18nProvider, loadInitialLocale } from "../i18n";
import { applyCachedTheme } from "../lib/theme";
import { install } from "./bridge";
import { provideClipboard } from "./clipboard";
import type { State } from "./connection";
import { followFiles } from "./files";
import { codeOf, SignIn } from "./SignIn";
import { setState, showProblem } from "./status";
import "../styles.css";

/** The code of the link this was opened with, taken out of the address and the history at once. */
function takeCode(): string | null {
  const code = location.hash ? codeOf(location.href) : null;
  if (location.hash) history.replaceState(null, "", location.pathname);
  return code;
}

const element = document.getElementById("root")!;
let root: Root | null = null;
let started = false;

function onState(state: State) {
  setState(state);
  if (state === "open" && !started) {
    started = true;
    root?.unmount();
    root = null;
    void import("../main");
  } else if (state === "refused" && started) {
    // Signed out from the server: back to the sign-in page, and nothing of the tasks left on screen.
    location.reload();
  }
}

provideClipboard();
const connection = install(takeCode(), onState);
followFiles(connection, showProblem);
// A link opened in a tab that shows the page already only changes what follows the `#`.
window.addEventListener("hashchange", () => {
  const code = takeCode();
  if (code && !started) connection.signIn(code);
});

applyCachedTheme();
void loadInitialLocale().then(() => {
  if (started) return;
  root = createRoot(element);
  root.render(
    <StrictMode>
      <I18nProvider>
        <SignIn onCode={(code) => connection.signIn(code)} />
      </I18nProvider>
    </StrictMode>,
  );
});
