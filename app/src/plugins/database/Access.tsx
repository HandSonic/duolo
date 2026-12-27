import { useEffect, useState } from "react";
import { ChevronLeft, ChevronRight, TriangleAlert } from "lucide-react";
import { errorMessage, useI18n, useT } from "../../i18n";
import type { Project } from "../../lib/api";
import type { DatabaseAccess, DatabaseConnection, DatabaseGrant, DatabaseLibraryEntry } from "./api";
import { useDatabase } from "./context";

/** How long ago, in the user's language: "3 minutes ago". */
export function ago(at: number, locale: string) {
  const s = Math.max(0, Date.now() / 1000 - at);
  const format = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
  if (s < 60) return format.format(0, "second");
  if (s < 3600) return format.format(-Math.floor(s / 60), "minute");
  if (s < 86400) return format.format(-Math.floor(s / 3600), "hour");
  return format.format(-Math.floor(s / 86400), "day");
}

/** Who may use a connection: the projects it is linked to, or in one of them the default and the tasks set on their
 *  own. Starts on `project` when the connection is linked to it. */
export function AccessPane({ connection: c, projects, project, task, revision, onChanged }: {
  connection: DatabaseLibraryEntry;
  projects: Project[];
  project: string | null;
  /** The task in view, listed first. */
  task: number | null;
  revision: number;
  onChanged(): void;
}) {
  const db = useDatabase();
  const t = useT();
  const [shown, setShown] = useState(project !== null && c.projects.includes(project) ? project : null);
  const [grants, setGrants] = useState<DatabaseGrant[] | null>(null);
  const [error, setError] = useState("");
  const inside = projects.find((p) => p.id === shown && c.projects.includes(p.id)) ?? null;
  const id = inside?.id;
  useEffect(() => {
    if (!id) return;
    let live = true;
    db.grants(id, c.id).then(
      (list) => live && setGrants(list),
      (e) => live && setError(errorMessage(t, e)),
    );
    return () => {
      live = false;
    };
  }, [db, id, c.id, revision, t]);
  const changed = () => {
    setError("");
    onChanged();
  };
  const onError = (e: unknown) => setError(errorMessage(t, e));
  return (
    <>
      {error && <p role="alert" className="db-error">{error}</p>}
      {inside ? (
        <>
          <button className="db-crumb" onClick={() => { setShown(null); setGrants(null); }}>
            <ChevronLeft size={14} />
            {t("db.tabLinks")} / {inside.name}
          </button>
          <Access project={inside} connection={{ ...c, default_access: c.defaults[inside.id] }} grants={grants} first={task} onChanged={changed} onError={onError} />
        </>
      ) : (
        <Links connection={c} projects={projects} onOpenProject={(p) => { setGrants(null); setShown(p); }} onChanged={changed} onError={onError} />
      )}
    </>
  );
}

/** The projects a connection is linked to, for the whole app: check one to link it (its tasks get nothing until
 *  allowed), pick the default for its tasks, or open its task access. Unchecking asks first: the project's tasks
 *  lose the connection, their own settings too. */
function Links({
  connection: c,
  projects,
  onOpenProject,
  onChanged,
  onError,
}: {
  connection: DatabaseLibraryEntry;
  projects: Project[];
  onOpenProject(id: string): void;
  onChanged(): void;
  onError(e: unknown): void;
}) {
  const db = useDatabase();
  const t = useT();
  /** The project whose unlinking waits for a second click. */
  const [unlinking, setUnlinking] = useState<string | null>(null);
  const change = (work: Promise<void>) => void work.then(onChanged, onError);
  const writable = projects.some((p) => c.projects.includes(p.id) && c.defaults[p.id] === "write");
  return (
    <div className="db-access-pane">
      <p className="db-note">{t("db.linksNote")}</p>
      {projects.length === 0 ? (
        <div className="db-empty">{t("db.noProjects")}</div>
      ) : (
        <div className="db-card">
          {projects.map((p) => {
            const linked = c.projects.includes(p.id);
            return (
              <div key={p.id} className="db-link-group">
                <div className={`db-card-row${linked ? "" : " is-off"}`}>
                  <input
                    type="checkbox"
                    className="db-check"
                    checked={linked}
                    aria-label={t("db.linkTo", { project: p.name })}
                    onChange={() => (linked ? setUnlinking(p.id) : change(db.link(p.id, c.id)))}
                  />
                  <span className="grow db-task">
                    <span className="ellipsis">{p.name}</span>
                    <small className="db-hint">{t("db.tabAccessCount", { count: p.tasks.length })}</small>
                  </span>
                  {linked && (
                    <select
                      className="db-select"
                      aria-label={`${p.name} · ${t("db.defaultAccess")}`}
                      title={t("db.defaultAccess")}
                      value={c.defaults[p.id] ?? ""}
                      onChange={(e) => change(db.setDefault(p.id, c.id, (e.target.value || null) as DatabaseAccess))}
                    >
                      {LEVELS.map(([access, name]) => (
                        <option key={name} value={access ?? ""}>
                          {t(name)}
                        </option>
                      ))}
                    </select>
                  )}
                  {linked && (
                    <button className="link-btn db-open-project" onClick={() => onOpenProject(p.id)}>
                      {t("db.taskAccess")}
                      <ChevronRight size={13} />
                    </button>
                  )}
                </div>
                {unlinking === p.id && (
                  <div className="db-card-row db-unlink">
                    <span className="grow">{t("db.unlinkNote", { project: p.name, count: p.tasks.length })}</span>
                    <button className="btn small" onClick={() => setUnlinking(null)}>
                      {t("common.cancel")}
                    </button>
                    <button
                      className="btn small primary danger"
                      onClick={() => {
                        setUnlinking(null);
                        change(db.unlink(p.id, c.id));
                      }}
                    >
                      {t("db.unlink")}
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
      {writable && (
        <p className="db-warn">
          <TriangleAlert size={13} strokeWidth={2} />
          {t("db.writeDefaultWarning")}
        </p>
      )}
      {c.projects.length === 0 && projects.length > 0 && <p className="db-hint">{t("db.notLinkedNote")}</p>}
    </div>
  );
}

/** Agent access levels and their descriptions. */
export const LEVELS: [DatabaseAccess, "db.noAccess" | "db.read" | "db.ask" | "db.write", "db.noneHint" | "db.readHint" | "db.askHint" | "db.writeHint"][] = [
  [null, "db.noAccess", "db.noneHint"],
  ["read", "db.read", "db.readHint"],
  ["ask", "db.ask", "db.askHint"],
  ["write", "db.write", "db.writeHint"],
];

/** Override the project default for one task. */
function AccessPicker({ value, onChange, label }: { value: DatabaseAccess; onChange(a: DatabaseAccess): void; label: string }) {
  const t = useT();
  return (
    <span className="db-access" role="radiogroup" aria-label={label}>
      {LEVELS.map(([access, text]) => (
        <button
          key={text}
          role="radio"
          aria-checked={value === access}
          className={value === access ? `is-on${access === "write" ? " is-write" : ""}` : ""}
          onClick={() => value !== access && onChange(access)}
        >
          {t(text)}
        </button>
      ))}
    </span>
  );
}

/** Agent access: the project's default, then only the tasks set on their own (and the task the window was
 *  opened from); the others fold into one line. */
function Access({
  project,
  connection: c,
  grants,
  first,
  onChanged,
  onError,
}: {
  project: Project;
  connection: DatabaseConnection;
  grants: DatabaseGrant[] | null;
  first: number | null;
  onChanged(): void;
  onError(e: unknown): void;
}) {
  const db = useDatabase();
  const { t, locale } = useI18n();
  const [restOpen, setRestOpen] = useState(false);
  const change = (work: Promise<void>) => void work.then(onChanged, onError);
  const fallback = c.default_access ?? null;
  const grantOf = (task: number) => grants?.find((g) => g.task === task);
  // The task the window was opened from first, the others in the sidebar's order.
  const own = project.tasks
    .filter((task) => task.id === first || grantOf(task.id)?.overridden)
    .sort((a, b) => Number(b.id === first) - Number(a.id === first));
  const rest = project.tasks.filter((task) => !own.includes(task));
  const title = (task: Project["tasks"][number]) => (task.untitled ? t("task.untitled") : task.title);
  const levelName = (a: DatabaseAccess) => t(LEVELS.find(([x]) => x === a)![1]);
  return (
    <div className="db-access-pane">
      <p className="db-note">{t("db.aiNote")}</p>
      <section className="db-section">
        <h4>{t("db.defaultAccess")}</h4>
        <div className="db-card db-default">
          <div className="db-levels" role="radiogroup" aria-label={t("db.defaultAccess")}>
            {LEVELS.map(([access, name, hint]) => (
              <button
                key={name}
                role="radio"
                aria-checked={fallback === access}
                className={fallback === access ? `is-on${access === "write" ? " is-write" : ""}` : ""}
                onClick={() => fallback !== access && change(db.setDefault(project.id, c.id, access))}
              >
                <strong>{t(name)}</strong>
                <small>{t(hint)}</small>
              </button>
            ))}
          </div>
          {fallback === "write" && (
            <p className="db-warn">
              <TriangleAlert size={13} strokeWidth={2} />
              {t("db.writeDefaultWarning")}
            </p>
          )}
        </div>
      </section>
      <section className="db-section">
        <h4>{t("db.ownSettings")}</h4>
        <div className="db-card">
          {project.tasks.length === 0 && <div className="db-card-row db-hint">{t("db.noTasks")}</div>}
          {project.tasks.length > 0 && own.length === 0 && <div className="db-card-row db-hint">{t("db.allDefault")}</div>}
          {own.map((task) => {
            const grant = grantOf(task.id);
            return (
              <div key={task.id} className={`db-card-row${task.id === first ? " is-first" : ""}`}>
                <span className="grow db-task">
                  <span className="db-task-title">
                    <span className="db-task-id">#{task.id}</span>
                    <span className="ellipsis" title={title(task)}>
                      {title(task)}
                    </span>
                    {task.id === first && <span className="db-tag">{t("db.openedFrom")}</span>}
                  </span>
                  <small className="db-hint">
                    {grant && grant.used > 0 && grant.last !== null
                      ? t("db.used", { count: grant.used, time: ago(grant.last, locale) })
                      : t("db.notUsed")}
                  </small>
                </span>
                {grant?.overridden && (
                  <button className="link-btn" onClick={() => change(db.inherit(task.id, c.id))}>
                    {t("db.useDefault")}
                  </button>
                )}
                <AccessPicker
                  label={`#${task.id}`}
                  value={grant?.access ?? null}
                  onChange={(a) => change(db.grant(project.id, task.id, c.id, a))}
                />
              </div>
            );
          })}
          {rest.length > 0 && (
            <button className="db-rest" aria-expanded={restOpen} onClick={() => setRestOpen(!restOpen)}>
              <ChevronRight size={12} strokeWidth={2.2} className={restOpen ? "is-open" : ""} />
              {t("db.restTasks", { count: rest.length, access: levelName(fallback) })}
            </button>
          )}
          {restOpen &&
            rest.map((task) => (
              <div key={task.id} className="db-rest-row">
                <span className="db-task-id">#{task.id}</span>
                <span className="grow ellipsis" title={title(task)}>
                  {title(task)}
                </span>
                <button className="link-btn" onClick={() => change(db.grant(project.id, task.id, c.id, fallback))}>
                  {t("db.setOwn")}
                </button>
              </div>
            ))}
        </div>
      </section>
    </div>
  );
}
