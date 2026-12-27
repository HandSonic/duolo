// A SQL editor for the UI kit (app/src/ui): what it completes comes from the caller.
import { lazy, Suspense } from "react";

/** What a statement can name. Called as the user types: answers are to be kept by the caller. */
export interface SqlNames {
  /** Tables whose name has `term` in it. */
  tables(term: string): Promise<{ schema: string; table: string }[]>;
  columns(table: { schema: string; table: string }): Promise<{ name: string; type: string }[]>;
  /** A name as the statement needs it: quoted when it has to be. */
  write(name: string): string;
}

export interface SqlEditorProps {
  value: string;
  /** The database's kind, for its keywords. */
  dialect: string;
  names: SqlNames;
  label: string;
  placeholder: string;
  focus: boolean;
  onChange(value: string): void;
  onSelect(from: number, to: number): void;
  onRun(): void;
  onExecute(): void;
}

const View = lazy(() => import("./SqlEditorView"));

export function SqlEditor(props: SqlEditorProps) {
  return (
    <Suspense fallback={<div className="code-editor sql-editor" />}>
      <View {...props} />
    </Suspense>
  );
}
