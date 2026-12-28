import { useEffect, useRef, useState } from "react";

import { useT } from "../i18n";
import { isMac } from "../lib/platform";
import { useModalFocus } from "../lib/modal";

/**
 * Quitting while agents work, phones are paired or automations are on: keep Duolo running in the background
 * (the default button), quit and leave the agents in terminals running, or stop everything and quit. "Remember" makes
 * the choice the answer from now on.
 */
export function QuitDialog({
  live,
  kept,
  keeps,
  onBackground,
  onQuit,
  onDone,
  onError,
}: {
  /** Agents running now. */
  live: number;
  /** How many of them go on without Duolo. */
  kept: number;
  /** Agents in terminals can go on without Duolo. */
  keeps: boolean;
  onBackground(remember: boolean): Promise<void>;
  onQuit(stop: boolean, remember: boolean): Promise<void>;
  onDone(): void;
  onError(err: unknown): void;
}) {
  const t = useT();
  const [remember, setRemember] = useState(false);
  const [running, setRunning] = useState(false);
  const button = useRef<HTMLButtonElement>(null);

  useModalFocus(button);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onDone();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onDone]);

  const run = (action: (remember: boolean) => Promise<void>) => async () => {
    setRunning(true);
    try {
      await action(remember);
    } catch (err) {
      onError(err);
    }
    onDone();
  };

  return (
    <div className="scrim" onMouseDown={onDone}>
      <div className="dialog" role="dialog" onMouseDown={(e) => e.stopPropagation()}>
        <h2>{t("quit.title")}</h2>
        <p>{live > 0 ? t("quit.bodyWorking", { count: live }) : t("quit.body")}</p>
        <p>{t(isMac ? "quit.reopenMac" : "quit.reopenTray")} {!isMac && t("quit.trayFallback")}</p>
        {keeps && live > 0 && (
          <p>
            {t("quit.leaveHint")} {live > kept && t("quit.leaveStops", { count: live - kept })}
          </p>
        )}
        <label className="dialog-remember">
          <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
          {t("quit.remember")}
        </label>
        <div className="dialog-actions">
          <button className="btn" onClick={onDone}>
            {t("common.cancel")}
          </button>
          <button className="btn danger" disabled={running} onClick={run((remember) => onQuit(true, remember))}>
            {t("quit.stopAll")}
          </button>
          {keeps && live > 0 && (
            <button className="btn" disabled={running} onClick={run((remember) => onQuit(false, remember))}>
              {t("quit.leave")}
            </button>
          )}
          <button ref={button} className="btn primary" disabled={running} onClick={run(onBackground)}>
            {t("quit.background")}
          </button>
        </div>
      </div>
    </div>
  );
}
