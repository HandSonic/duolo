import { Fragment, useMemo, useState, type ReactNode } from "react";
import { FileMinus2, FilePen, FilePlus2, FileSymlink, Plus, X } from "lucide-react";
import { useT } from "../i18n";
import type { DiffLine, FileChange, FileDiff, LineComment } from "../lib/api";
import { composing, matches } from "../lib/platform";

/** A flattened diff row for range selection. */
type Row = { kind: "hunk"; section: string; at: string; oldStart: number } | { kind: "line"; line: DiffLine };

const KIND_LABEL = {
  added: "changes.kind.added",
  modified: "changes.kind.modified",
  deleted: "changes.kind.deleted",
  renamed: "changes.kind.renamed",
} as const;

/** One file in a list of changes. `after` sits beside it, such as a review's "viewed" mark. */
export function FileRow({ file, on, comments, onPick, after }: {
  file: FileChange; on: boolean; comments: number; onPick(): void; after?: ReactNode;
}) {
  const t = useT();
  const Icon = { added: FilePlus2, modified: FilePen, deleted: FileMinus2, renamed: FileSymlink }[file.kind];
  const slash = file.path.lastIndexOf("/");
  return (
    <li className={after ? "changes-file-row" : undefined}>
      <button
        className={`changes-file is-${file.kind} ${on ? "is-on" : ""}`}
        title={file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}
        onClick={onPick}
      >
        <span title={t(KIND_LABEL[file.kind])} className="changes-kind">
          <Icon size={13} strokeWidth={1.75} />
        </span>
        <span className="changes-name ellipsis">
          {file.path.slice(slash + 1)}
          {slash > 0 && <span className="dim"> {file.path.slice(0, slash)}</span>}
        </span>
        {comments > 0 && <span className="changes-badge">{comments}</span>}
        {file.binary ? (
          <span className="dim">{t("changes.binaryShort")}</span>
        ) : (
          <span className="changes-count">
            <span className="ins">+{file.insertions}</span> <span className="del">−{file.deletions}</span>
          </span>
        )}
      </button>
      {after}
    </li>
  );
}

/** Deleted lines keep their original line numbers. */
function anchor(line: DiffLine): { old: boolean; n: number } {
  return line.new != null ? { old: false, n: line.new } : { old: true, n: line.old ?? 0 };
}

/** Convert a selected row range to the location and code for a comment. */
function selection(rows: Row[], a: number, b: number) {
  const lines = rows.slice(Math.min(a, b), Math.max(a, b) + 1).flatMap((r) => (r.kind === "line" ? [r.line] : []));
  const current = lines.filter((l) => l.new != null).map((l) => l.new!);
  const old = current.length === 0;
  const numbers = old ? lines.map((l) => l.old ?? 0) : current;
  const sign = { added: "+", deleted: "-", context: " " };
  return {
    old,
    start: Math.min(...numbers),
    end: Math.max(...numbers),
    code: lines.map((l) => sign[l.kind] + l.text).join("\n"),
  };
}

type Picked = { rows: Row[]; a: number; b: number };

/** An addition has no old line. Tie it to the preceding old line, or the start of its hunk. */
function origin(rows: Row[], i: number) {
  let old: number | null = null;
  for (; i >= 0; i--) {
    const row = rows[i];
    if (row.kind === "hunk") return `${old ?? "start" + row.oldStart}:${row.section}`;
    old ??= row.line.old;
  }
}

/** Follow the selected code through a refresh only when the range is unique in both diffs. */
function follow({ rows: before, a, b }: Picked, rows: Row[]): Picked | "detached" {
  // Patch rows are single lines. Include both boundaries so a prefix or suffix never counts as a match.
  const encode = (list: Row[]) => "\n" + list.map((r) =>
    r.kind === "hunk" ? r.at + r.section : r.line.kind + ":" + r.line.text).join("\n") + "\n";
  const old = encode(before);
  const next = encode(rows);
  if (old === next) return { rows, a, b };
  const lo = Math.min(a, b);
  const range = encode(before.slice(lo, Math.max(a, b) + 1));
  const at = next.indexOf(range);
  if (at < 0 || at !== next.lastIndexOf(range) || old.indexOf(range) !== old.lastIndexOf(range)) return "detached";
  const shift = next.slice(0, at).split("\n").length - 1 - lo;
  if (origin(before, lo) !== origin(rows, lo + shift)) return "detached";
  return { rows, a: a + shift, b: b + shift };
}

/** Format hunk headers in unified diff notation. */
function hunkHeader(h: FileDiff["hunks"][number]) {
  const old = h.lines.filter((l) => l.kind !== "added").length;
  const now = h.lines.filter((l) => l.kind !== "deleted").length;
  const range = (start: number, count: number) => (count === 1 ? `${start}` : `${start},${count}`);
  return `@@ -${range(h.oldStart, old)} +${range(h.newStart, now)} @@`;
}

export function DiffView({
  file,
  diff,
  error,
  comments,
  onAdd,
  onRemove,
  placeholder,
}: {
  file: FileChange;
  diff: FileDiff | null;
  error?: string | null;
  comments: LineComment[];
  onAdd(c: LineComment): void;
  onRemove(c: LineComment): void;
  /** What the comment box asks for: by default a change for the agent. */
  placeholder?: string;
}) {
  const t = useT();
  const rows = useMemo<Row[]>(
    () =>
      diff?.hunks.flatMap((h) => [
        { kind: "hunk" as const, section: h.section, at: hunkHeader(h), oldStart: h.oldStart },
        ...h.lines.map((line) => ({ kind: "line" as const, line })),
      ]) ?? [],
    [diff],
  );
  // Row range under the open comment editor.
  const [draft, setDraft] = useState<Picked | "detached" | null>(null);
  const [text, setText] = useState("");

  const picked = draft === "detached" ? null : draft;
  if (diff && picked && picked.rows !== rows) {
    setDraft(follow(picked, rows));
    return null;
  }
  const pick = (i: number, extend: boolean) => {
    setDraft({ rows, a: extend && picked ? picked.a : i, b: i });
  };
  const save = () => {
    if (!picked || !text.trim()) return;
    onAdd({ path: file.path, ...selection(rows, picked.a, picked.b), body: text.trim() });
    setDraft(null);
    setText("");
  };
  // Attach each comment after the last line in its selection.
  const after = (line: DiffLine) => {
    const at = anchor(line);
    return comments.filter((c) => c.old === at.old && c.end === at.n);
  };

  if (error) return <p className="review-note changes-empty changes-error selectable" role="alert">{error}</p>;
  if (!diff) return <p className="review-note changes-empty">{t("changes.loading")}</p>;
  const lo = picked ? Math.min(picked.a, picked.b) : -1;
  const hi = picked ? Math.max(picked.a, picked.b) : -1;
  const composer = (
    <tr className="diff-comment-row">
      <td colSpan={3}>
        <div className="diff-compose">
          {draft === "detached" && <span role="status">{t("changes.reselectLine")}</span>}
          <textarea
            className="text-input"
            autoFocus
            rows={3}
            value={text}
            placeholder={placeholder ?? t("changes.commentPlaceholder")}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (composing(e.nativeEvent)) return;
              if (e.key === "Escape") setDraft(null);
              if (matches(e.nativeEvent, "⌘↵")) save();
            }}
          />
          <div className="diff-compose-actions">
            <button className="btn" onClick={() => setDraft(null)}>
              {t("common.cancel")}
            </button>
            <button className="btn primary" disabled={!picked || !text.trim()} onClick={save}>
              {t("changes.addComment")}
            </button>
          </div>
        </div>
      </td>
    </tr>
  );
  return (
    <div className="diff">
      <div className="diff-file-head">
        <span className="diff-file-path ellipsis">{file.path}</span>
        <span className="diff-file-ins">+{file.insertions}</span>
        <span className="diff-file-del">−{file.deletions}</span>
      </div>
      {file.oldPath && <p className="diff-note">{t("changes.renamedFrom", { path: file.oldPath })}</p>}
      {diff.binary && <p className="diff-note">{t("changes.binary")}</p>}
      {diff.tooLarge && <p className="diff-note">{t("changes.tooLarge")}</p>}
      {!diff.binary && !diff.tooLarge && rows.length === 0 && <p className="diff-note">{t("changes.noContent")}</p>}
      <table className="diff-table">
        <tbody>
          {draft === "detached" && composer}
          {rows.map((row, i) =>
            row.kind === "hunk" ? (
              <tr key={i} className="diff-hunk">
                <td className="diff-hunk-num" colSpan={2} />
                <td className="diff-hunk-text">
                  {row.at} {row.section}
                </td>
              </tr>
            ) : (
              <Fragment key={i}>
                <tr className={`diff-line is-${row.line.kind} ${i >= lo && i <= hi ? "is-picked" : ""}`}>
                  <td className="diff-num">{row.line.old ?? ""}</td>
                  <td
                    className="diff-num is-new"
                    title={t("changes.commentHint")}
                    onClick={(e) => pick(i, e.shiftKey)}
                  >
                    <span className="diff-add-comment">
                      <Plus size={11} strokeWidth={2.25} />
                    </span>
                    {row.line.new ?? ""}
                  </td>
                  <td className="diff-text">
                    <span className="diff-sign">{row.line.kind === "added" ? "+" : row.line.kind === "deleted" ? "-" : " "}</span>
                    {row.line.text}
                  </td>
                </tr>
                {after(row.line).map((c, j) => (
                  <tr key={`c${j}`} className="diff-comment-row">
                    <td colSpan={3}>
                      <div className="diff-comment">
                        <span className="dim">
                          {c.start === c.end ? t("changes.line", { n: c.start }) : t("changes.lines", { start: c.start, end: c.end })}
                        </span>
                        <span className="grow diff-comment-body">{c.body}</span>
                        <button className="icon-btn" title={t("changes.deleteComment")} onClick={() => onRemove(c)}>
                          <X size={12} strokeWidth={1.75} />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
                {i === hi && composer}
              </Fragment>
            ),
          )}
        </tbody>
      </table>
      {diff.truncated && <p className="diff-note">{t("changes.truncated")}</p>}
    </div>
  );
}
