/** What a browser shows over the UI: the server's file picker, and that the connection is gone. */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ArrowUp, File as FileIcon, Folder as FolderIcon, Upload, WifiOff } from "lucide-react";

import { errorMessage, useT } from "../i18n";
import { listen } from "@tauri-apps/api/event";
import { allTasks, writerOf } from "../lib/format";
import { api, type Snapshot } from "../lib/api";
import { agentOptions, type AgentOption } from "../lib/agents";
import { notifySetupReady, onSetupRequest } from "../lib/setup";
import { composing } from "../lib/platform";
import { useModalFocus } from "../lib/modal";
import { uploadHere } from "./files";
import { usePick, type Folder, type Pick } from "./picker";
import { onProblem, watchState, webState } from "./status";
import "./web.css";

const ICON = { size: 14, strokeWidth: 1.75 } as const;

export function Layer() {
  const pick = usePick();
  const state = useSyncExternalStore(watchState, webState);
  useTitle();
  return (
    <>
      {state === "lost" && <Offline />}
      <Problem />
      <Setup />
      {pick && <Picker key={pick.options.title ?? ""} pick={pick} />}
    </>
  );
}

/** The tab says how many tasks wait for the user, as the desktop's icon does. */
function useTitle() {
  useEffect(() => {
    const show = (snapshot: Snapshot) => {
      const waiting = allTasks(snapshot).filter((task) => writerOf(task)?.status === "needs_input").length;
      document.title = waiting > 0 ? `(${waiting}) Duolo` : "Duolo";
    };
    const unlisten = listen<Snapshot>("snapshot", ({ payload }) => show(payload));
    // The first one may have come before anyone listened; the next only comes when something changes.
    api.snapshot().then(show, () => {});
    return () => void unlisten.then((stop) => stop());
  }, []);
}

function Offline() {
  const t = useT();
  return (
    <div className="web-offline" role="status">
      <WifiOff {...ICON} />
      <span>{t("web.offline")}</span>
    </div>
  );
}

/** What went wrong with a paste or drop, which has no place of its own in the UI. */
function Problem() {
  const t = useT();
  const [error, setError] = useState<unknown>(null);
  useEffect(() => onProblem(setError), []);
  useEffect(() => {
    if (error == null) return;
    const timer = setTimeout(() => setError(null), 8000);
    return () => clearTimeout(timer);
  }, [error]);
  return error == null ? null : <div className="web-offline" role="alert">{errorMessage(t, error)}</div>;
}

/** Instead of the desktop's install and sign-in window: what to run on the server. */
function Setup() {
  const t = useT();
  const [agent, setAgent] = useState<AgentOption | null>(null);
  const done = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const find = async (id: string) => agentOptions(await api.environment()).find((a) => a.id === id) ?? null;
    return onSetupRequest(({ agent: id }) => void find(id).then(setAgent, () => {}));
  }, []);
  useEffect(() => done.current?.focus(), [agent]);
  if (!agent) return null;
  const command = agent.installed ? agent.command : agent.install;
  // It may have been run by now: looks again, and the rest of the UI with it.
  const close = () => {
    setAgent(null);
    void api.environment().then((env) => {
      const now = agentOptions(env).find((a) => a.id === agent.id);
      if (now?.installed && now.signedIn !== false) notifySetupReady(agent.id);
    }, () => {});
  };
  return (
    <div
      className="scrim web-picker-scrim"
      onMouseDown={(e) => e.target === e.currentTarget && close()}
      onKeyDown={(e) => e.key === "Escape" && (e.stopPropagation(), close())}
    >
      <div className="dialog" role="dialog" aria-modal="true" aria-label={agent.name}>
        <h2>{t(agent.installed ? "setup.signInTitle" : "setup.installTitle", { agent: agent.name })}</h2>
        <p>{t("web.agentNote")}</p>
        {command && <pre className="web-command">{command}</pre>}
        <div className="dialog-actions">
          <button className="btn primary" ref={done} onClick={close}>
            {t("common.done")}
          </button>
        </div>
      </div>
    </div>
  );
}

function Picker({ pick }: { pick: Pick }) {
  const t = useT();
  const { directory = false, multiple = false, title, defaultPath, filters } = pick.options;
  const [folder, setFolder] = useState<Folder | null>(null);
  const [path, setPath] = useState(defaultPath ?? "");
  const [chosen, setChosen] = useState<string[]>([]);
  const [hidden, setHidden] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const input = useRef<HTMLInputElement>(null);
  const upload = useRef<HTMLInputElement>(null);
  useModalFocus(input);

  const open = useCallback(
    async (to: string | null) => {
      setBusy(true);
      try {
        const next = await pick.list(to);
        setFolder(next);
        setPath(next.path);
        setChosen([]);
        setError(null);
      } catch (err) {
        setError(err);
      }
      setBusy(false);
    },
    [pick],
  );
  useEffect(() => {
    void pick.list(defaultPath || null).catch(() => pick.list(null)).then((first) => {
      setFolder(first);
      setPath(first.path);
    }, setError);
  }, [pick, defaultPath]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || composing(e)) return;
      e.preventDefault();
      e.stopPropagation();
      pick.done(null);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [pick]);

  const inside = (name: string) => `${folder!.path.replace(/\/$/, "")}/${name}`;
  const fits = (name: string) =>
    !filters?.length || filters.some((f) => f.extensions.some((e) => e === "*" || name.toLowerCase().endsWith(`.${e.toLowerCase()}`)));
  const shown = (names: string[]) => (hidden ? names : names.filter((name) => !name.startsWith(".")));
  const toggle = (name: string) => {
    const full = inside(name);
    if (!multiple) return setChosen([full]);
    setChosen((had) => (had.includes(full) ? had.filter((p) => p !== full) : [...had, full]));
  };
  // A folder is the one open, or one typed; files are those marked.
  const finish = async () => {
    if (!directory) return chosen.length > 0 && pick.done(chosen);
    if (!folder) return;
    if (path === folder.path) return pick.done([folder.path]);
    await open(path);
  };
  const send = async (files: FileList | null) => {
    if (!files?.length) return;
    setBusy(true);
    try {
      pick.done(await uploadHere([...files]));
    } catch (err) {
      setError(err);
      setBusy(false);
    }
  };

  return (
    <div className="scrim web-picker-scrim" onMouseDown={(e) => e.target === e.currentTarget && pick.done(null)}>
      <div className="dialog web-picker" role="dialog" aria-modal="true" aria-label={title ?? t(directory ? "web.pickFolder" : "web.pickFile")}>
        <h2>{title ?? t(directory ? "web.pickFolder" : "web.pickFile")}</h2>
        <div className="web-picker-path">
          <button
            type="button"
            className="icon-btn"
            title={t("web.parentFolder")}
            aria-label={t("web.parentFolder")}
            disabled={!folder?.parent || busy}
            onClick={() => void open(folder!.parent)}
          >
            <ArrowUp {...ICON} />
          </button>
          <input
            ref={input}
            className="add-box mono"
            value={path}
            aria-label={t("web.path")}
            spellCheck={false}
            onChange={(e) => setPath(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && !composing(e.nativeEvent) && void open(path)}
          />
        </div>
        <div className="web-picker-list" aria-busy={busy}>
          {folder && shown(folder.folders).map((name) => (
            <button key={`d-${name}`} type="button" className="web-picker-row" onClick={() => void open(inside(name))}>
              <FolderIcon {...ICON} className="dim" />
              <span className="ellipsis">{name}</span>
            </button>
          ))}
          {folder && !directory && shown(folder.files).filter(fits).map((name) => (
            <button
              key={`f-${name}`}
              type="button"
              className="web-picker-row"
              aria-pressed={chosen.includes(inside(name))}
              onClick={() => toggle(name)}
              onDoubleClick={() => pick.done([inside(name)])}
            >
              <FileIcon {...ICON} className="dim" />
              <span className="ellipsis">{name}</span>
            </button>
          ))}
          {folder?.more && <p className="dim">{t("web.moreFiles")}</p>}
        </div>
        {error != null && <p className="error" role="alert">{errorMessage(t, error)}</p>}
        <div className="dialog-actions">
          <label className="web-picker-hidden">
            <input type="checkbox" checked={hidden} onChange={(e) => setHidden(e.target.checked)} />
            {t("web.showHidden")}
          </label>
          {!directory && (
            <>
              <input ref={upload} type="file" hidden multiple={multiple} onChange={(e) => void send(e.target.files)} />
              <button type="button" className="btn" disabled={busy} onClick={() => upload.current?.click()}>
                <Upload {...ICON} /> {t("web.upload")}
              </button>
            </>
          )}
          <button type="button" className="btn" onClick={() => pick.done(null)}>{t("common.cancel")}</button>
          <button type="button" className="btn primary" disabled={busy || (directory ? !folder : chosen.length === 0)} onClick={() => void finish()}>
            {t("web.choose")}
          </button>
        </div>
      </div>
    </div>
  );
}
