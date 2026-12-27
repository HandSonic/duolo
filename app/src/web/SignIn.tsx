/** Shown until this browser is signed in: how to get a link, and a place to paste one. */
import { useState, useSyncExternalStore } from "react";

import { useT } from "../i18n";
import { composing } from "../lib/platform";
import { watchState, webState } from "./status";
import "./web.css";

const COMMAND = "duolo web link";

/** The code of a sign-in link, or the code alone. */
export function codeOf(text: string): string | null {
  const given = text.trim();
  const code = given.includes("#") ? new URLSearchParams(given.slice(given.indexOf("#") + 1)).get("code") : given;
  return code && /^[0-9a-f]{64}$/i.test(code) ? code : null;
}

export function SignIn({ onCode }: { onCode(code: string): void }) {
  const t = useT();
  const state = useSyncExternalStore(watchState, webState);
  const [text, setText] = useState("");
  const [tried, setTried] = useState(false);
  const code = codeOf(text);
  const submit = () => {
    if (!code) return;
    setTried(true);
    onCode(code);
  };
  return (
    <main className="web-sign-in">
      <h1>Duolo</h1>
      {state === "refused" ? (
        <>
          <p>{t("web.signInHow")}</p>
          <pre className="mono">{COMMAND}</pre>
          <p>{t("web.signInPaste")}</p>
          <div className="web-picker-path">
            <input
              className="add-box mono"
              value={text}
              autoFocus
              spellCheck={false}
              aria-label={t("web.signInLink")}
              placeholder={t("web.signInLink")}
              onChange={(e) => {
                setText(e.target.value);
                setTried(false);
              }}
              onKeyDown={(e) => e.key === "Enter" && !composing(e.nativeEvent) && submit()}
            />
            <button type="button" className="btn primary" disabled={!code} onClick={submit}>{t("web.signIn")}</button>
          </div>
          {(tried || (text.trim() !== "" && !code)) && (
            <p className="error" role="alert">{t(tried ? "web.signInRefused" : "web.signInNotALink")}</p>
          )}
        </>
      ) : (
        <p role="status">{t("web.connecting")}</p>
      )}
    </main>
  );
}
