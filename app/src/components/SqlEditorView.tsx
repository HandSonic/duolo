// SqlEditor's editor (CodeMirror 6). Loaded when first needed.
import { useEffect, useRef } from "react";
import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap, type CompletionContext, type CompletionResult } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { bracketMatching, LanguageDescription, syntaxHighlighting } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { search, searchKeymap } from "@codemirror/search";
import { Compartment, EditorState, Prec } from "@codemirror/state";
import { drawSelection, EditorView, highlightActiveLineGutter, keymap, lineNumbers, placeholder } from "@codemirror/view";
import { useT } from "../i18n";
import { changeBetween, FromFile, HIGHLIGHT, phrases } from "./CodeEditor";
import type { SqlEditorProps, SqlNames } from "./SqlEditor";

/** The language data's name for a database's own SQL. */
const LANGUAGES: [RegExp, string][] = [
  [/^(mysql|tidb|oceanbase|starrocks|doris)$/, "MySQL"],
  [/^mariadb$/, "MariaDB SQL"],
  [/^sqlserver$/, "MS SQL"],
  [/^(sqlite|duckdb)$/, "SQLite"],
  [/^(oracle|dameng)$/, "PLSQL"],
  [/^(postgres|cockroachdb|greenplum|yugabytedb|kingbase|gaussdb|opengauss)$/, "PostgreSQL"],
];

const bare = (name: string) => name.replace(/^["`[]|["`\]]$/g, "");

/** The tables a statement names after FROM, JOIN, UPDATE or INTO, with what each is called in it. */
function named(sql: string) {
  const name = '(?:"[^"]*"|`[^`]*`|\\[[^\\]]*\\]|[\\w$]+)';
  const found: { table: string; schema: string; alias: string }[] = [];
  for (const m of sql.matchAll(new RegExp(`\\b(?:from|join|update|into)\\s+(?:(${name})\\.)?(${name})(?:\\s+(?:as\\s+)?(\\w+))?`, "gi"))) {
    const alias = m[3] && !/^(where|on|join|left|right|inner|outer|full|cross|group|order|limit|set|values|select|using|having|union)$/i.test(m[3]) ? m[3] : "";
    found.push({ schema: bare(m[1] ?? ""), table: bare(m[2]), alias });
  }
  return found;
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

function complete(names: () => SqlNames) {
  return async (context: CompletionContext): Promise<CompletionResult | null> => {
    const word = context.matchBefore(/[\w$\u0080-￿]*/)!;
    const before = context.state.sliceDoc(Math.max(0, word.from - 200), word.from);
    const owner = /(["`[]?)([\w$]+)["`\]]?\.$/.exec(before)?.[2];
    if (!owner && word.from === word.to && !context.explicit) return null;
    const { tables, columns, write } = names();
    const all = await tables(word.text).catch(() => []);
    const known = (table: string, schema = "") => all.find((t) => same(t.table, table) && (!schema || same(t.schema, schema)));
    const used = named(context.state.doc.toString());
    const columnsOf = async (list: typeof used) =>
      (
        await Promise.all(
          list.map(async (u) => {
            const table = known(u.table, u.schema) ?? (await tables(u.table).catch(() => [])).find((t) => same(t.table, u.table)) ?? null;
            const found = table ? await columns(table).catch(() => []) : [];
            return found.map((c) => ({ label: c.name, apply: write(c.name), detail: c.type, type: "property", boost: 2 }));
          }),
        )
      ).flat();
    const tableOptions = (list: typeof all) => list.map((t) => ({ label: t.table, apply: write(t.table), detail: t.schema, type: "class", boost: 1 }));
    if (context.aborted) return null;
    if (owner) {
      const table = used.filter((u) => same(u.alias, owner) || same(u.table, owner));
      const found = await columnsOf(table.slice(0, 1));
      // "from sales." reads as a table called sales until the table's own name follows.
      const options = found.length ? found : tableOptions(all.filter((t) => same(t.schema, owner)));
      return options.length ? { from: word.from, options } : null;
    }
    const wantsTable = /\b(from|join|update|into|table)\s+$/i.test(before);
    const options = wantsTable ? tableOptions(all) : [...(await columnsOf(used.slice(0, 6))), ...tableOptions(all)];
    const seen = new Set<string>();
    return { from: word.from, options: options.filter((o) => !seen.has(o.label) && seen.add(o.label)) };
  };
}

export default function SqlEditorView(props: SqlEditorProps) {
  const { value, dialect, label, placeholder: hint, focus } = props;
  const t = useT();
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const parts = useRef({ language: new Compartment(), phrases: new Compartment(), hint: new Compartment() });
  const latest = useRef(props);
  latest.current = props;

  useEffect(() => {
    const run = (what: "onRun" | "onExecute") => () => (latest.current[what](), true);
    // One for as long as the editor lives: an answer is matched to who was asked, and dropped when that is another.
    const names = [{ autocomplete: complete(() => latest.current.names) }];
    const editor = new EditorView({
      parent: host.current!,
      state: EditorState.create({
        doc: latest.current.value,
        extensions: [
          // Before the default keys, where ⌘↵ opens a line.
          Prec.highest(keymap.of([{ key: "Mod-Enter", run: run("onRun") }, { key: "Mod-Shift-Enter", run: run("onExecute") }])),
          lineNumbers(),
          highlightActiveLineGutter(),
          history(),
          drawSelection(),
          syntaxHighlighting(HIGHLIGHT),
          bracketMatching(),
          closeBrackets(),
          autocompletion({ icons: false }),
          EditorState.languageData.of(() => names),
          search({ top: true }),
          EditorView.lineWrapping,
          keymap.of([...closeBracketsKeymap, ...defaultKeymap, ...searchKeymap, ...historyKeymap, ...completionKeymap, indentWithTab]),
          EditorView.contentAttributes.of({ "aria-label": label, spellcheck: "false", autocorrect: "off", autocapitalize: "off" }),
          EditorView.updateListener.of((update) => {
            if (update.docChanged && !update.transactions.some((tr) => tr.annotation(FromFile))) latest.current.onChange(update.state.doc.toString());
            if (update.docChanged || update.selectionSet) latest.current.onSelect(update.state.selection.main.from, update.state.selection.main.to);
          }),
          parts.current.language.of([]),
          parts.current.phrases.of(phrases(t)),
          parts.current.hint.of(placeholder(hint)),
        ],
      }),
    });
    view.current = editor;
    return () => {
      editor.destroy();
      view.current = null;
    };
    // The rest is kept up to date below, in the same editor.
  }, []);

  useEffect(() => {
    const editor = view.current;
    if (!editor) return;
    const text = editor.state.doc.toString();
    if (text !== value) editor.dispatch({ changes: changeBetween(text, value), annotations: FromFile.of(true) });
  }, [value]);
  useEffect(() => {
    let live = true;
    const name = LANGUAGES.find(([kinds]) => kinds.test(dialect))?.[1] ?? "SQL";
    void LanguageDescription.matchLanguageName(languages, name)?.load().then(
      (support) => live && view.current?.dispatch({ effects: parts.current.language.reconfigure(support) }),
      () => {
        // Its part of the app didn't load: plain text can still be edited.
      },
    );
    return () => {
      live = false;
    };
  }, [dialect]);
  useEffect(() => {
    view.current?.dispatch({ effects: [parts.current.phrases.reconfigure(phrases(t)), parts.current.hint.reconfigure(placeholder(hint))] });
  }, [t, hint]);
  useEffect(() => {
    if (focus) view.current?.focus();
  }, [focus]);
  return <div className="code-editor sql-editor" ref={host} />;
}
