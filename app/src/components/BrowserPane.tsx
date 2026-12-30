// The side panel's browser: a web page beside the task, mostly from a dev server an agent started.

import { useEffect, useRef, useState, type FormEvent } from "react";
import { ArrowLeft, ArrowRight, ExternalLink, RotateCw } from "lucide-react";

import { useT } from "../i18n";
import { api } from "../lib/api";
import { pageSandbox } from "../lib/platform";
import { localPort, reachableUrl } from "../lib/remoteLinks";
import type { OpenPage, Visited } from "../lib/sidePanel";

/** The address meant by what was typed: `3000` and `localhost:3000` are servers on this machine. Null: not a web page. */
export function addressOf(typed: string): string | null {
  const text = typed.trim();
  if (!text) return null;
  const named = /^\d{2,5}$/.test(text) ? `http://localhost:${text}` : /^[a-z][a-z\d+.-]*:\/\//i.test(text) ? text : null;
  try {
    // A machine's own servers rarely have https, other sites always do.
    const url = new URL(named ?? (localPort(`http://${text}`) !== null ? `http://${text}` : `https://${text}`));
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

/** A wildcard tells where the server listens. Both browsers need an address to reach it. */
async function pageUrl(task: number, url: string): Promise<string> {
  const link = new URL(await reachableUrl(task, url));
  if (link.hostname === "0.0.0.0" || link.hostname === "[::]") link.hostname = "localhost";
  return link.href;
}

const NOWHERE: Visited = { urls: [], at: -1, opened: 0 };

type Shown = { state: "loading" | "refused" | "unreachable" } | { state: "page"; src: string };

export function BrowserPane({
  task,
  page,
  visited: kept,
  hidden,
  settled,
  onVisited,
  onError,
}: {
  task: number;
  /** What was opened from outside, if anything. */
  page: OpenPage | null;
  /** Kept outside: the pane goes when another task is shown. */
  visited: Visited | null;
  hidden: boolean;
  /** False while the task comes on screen: what is typed then is for its agent. */
  settled: { readonly current: boolean };
  onVisited(visited: Visited): void;
  onError(err: unknown): void;
}) {
  const t = useT();
  const visited = kept ?? NOWHERE;
  const [typed, setTyped] = useState("");
  const [loads, setLoads] = useState(0);
  const [shown, setShown] = useState<Shown | null>(null);
  const field = useRef<HTMLInputElement>(null);
  const url = visited.urls[visited.at] ?? null;

  const go = (to: string, opened = visited.opened) => {
    const { urls, at } = visited;
    onVisited(urls[at] === to ? { urls, at, opened } : { urls: [...urls.slice(0, at + 1), to], at: at + 1, opened });
    setLoads((n) => n + 1);
  };
  useEffect(() => {
    const address = page && page.opened !== visited.opened && addressOf(page.url);
    if (address) go(address, page.opened);
  }, [page?.url, page?.opened]);
  useEffect(() => {
    if (!hidden && !url && settled.current) field.current?.focus();
  }, [hidden, url]);

  useEffect(() => {
    if (!url) return;
    setTyped(url);
    setShown({ state: "loading" });
    let current = true;
    const load = async () => {
      const link = await pageUrl(task, url);
      // A site elsewhere may answer only through the system's proxy, which the webview uses and this question doesn't.
      const refused = await api.refusesFrames(link).catch((err) => {
        if (localPort(link) !== null) throw err;
        return false;
      });
      if (current) setShown(refused ? { state: "refused" } : { state: "page", src: link });
    };
    load().catch(() => current && setShown({ state: "unreachable" }));
    return () => {
      current = false;
    };
  }, [task, url, loads]);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const address = addressOf(typed);
    if (address) go(address);
  };
  const move = (by: number) => onVisited({ ...visited, at: visited.at + by });
  const outside = () => url && void pageUrl(task, url).then(api.openUrl).catch(onError);
  const site = url ? new URL(url).host : "";

  return (
    <div className="browser-pane" hidden={hidden}>
      <form className="browser-bar" onSubmit={submit}>
        <button type="button" className="icon-btn" title={t("browser.back")} aria-label={t("browser.back")} disabled={visited.at <= 0} onClick={() => move(-1)}>
          <ArrowLeft size={14} strokeWidth={1.75} />
        </button>
        <button type="button" className="icon-btn" title={t("browser.forward")} aria-label={t("browser.forward")} disabled={visited.at >= visited.urls.length - 1} onClick={() => move(1)}>
          <ArrowRight size={14} strokeWidth={1.75} />
        </button>
        <button type="button" className="icon-btn" title={t("browser.reload")} aria-label={t("browser.reload")} disabled={!url} onClick={() => setLoads((n) => n + 1)}>
          <RotateCw size={13} strokeWidth={1.75} />
        </button>
        <input
          ref={field}
          className="text-input"
          value={typed}
          placeholder={t("browser.address")}
          aria-label={t("browser.address")}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          onChange={(e) => setTyped(e.target.value)}
          onFocus={(e) => e.target.select()}
        />
        <button type="button" className="icon-btn" title={t("browser.outside")} aria-label={t("browser.outside")} disabled={!url} onClick={outside}>
          <ExternalLink size={14} strokeWidth={1.75} />
        </button>
      </form>
      {shown?.state === "page" ? (
        <iframe key={loads} className="files-page" sandbox={pageSandbox} src={shown.src} title={site} />
      ) : (
        <div className="files-empty">
          {!shown && <div className="files-empty-hint">{t("browser.hint")}</div>}
          {shown?.state === "unreachable" && <div className="files-empty-hint">{t("browser.unreachable", { site })}</div>}
          {shown?.state === "refused" && (
            <>
              <div className="files-empty-hint">{t("browser.refused", { site })}</div>
              <button type="button" className="btn" onClick={outside}>
                {t("browser.outside")}
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
