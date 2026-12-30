import { useEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react";

import { useT } from "../i18n";
import { api, type Agent, type ChatCommand } from "../lib/api";
import { composing } from "../lib/platform";

/** What is being written of a command: the first word up to the caret, when it starts like one. */
export function commandAt(text: string, caret: number): string | null {
  const start = text.slice(0, caret);
  return /^[/$]\S*$/.test(start) ? start : null;
}

/** The exact command first so Enter sends it, then other prefixes and substring matches. */
export function matching(commands: ChatCommand[], typed: string): ChatCommand[] {
  const word = typed.slice(1).toLowerCase();
  const same = commands.filter((c) => c.name[0] === typed[0]);
  const at = (c: ChatCommand) => c.name.slice(1).toLowerCase().indexOf(word);
  return [
    ...same.filter((c) => c.name === typed),
    ...same.filter((c) => c.name !== typed && at(c) === 0),
    ...same.filter((c) => at(c) > 0),
  ];
}

/** The agent's own commands and skills, asked for when first needed: they can be many and don't change in a chat. */
export function useChatCommands(task: number, agent: Agent) {
  const [commands, setCommands] = useState<ChatCommand[] | null>(null);
  const asked = useRef<Promise<ChatCommand[]> | null>(null);
  const live = agent.status === "running" || agent.status === "idle" || agent.status === "needs_input";
  // Another process may know others.
  useEffect(() => {
    setCommands(null);
    return () => { asked.current = null; };
  }, [task, agent.id, agent.kind, live]);
  const load = () => {
    if (asked.current || !live) return;
    const request = api.chatCommands({ task, agent: agent.id });
    asked.current = request;
    request.catch(() => []).then((found) => {
      if (asked.current !== request) return;
      setCommands(found);
      // It didn't tell in time: ask again next time.
      if (found.length === 0) asked.current = null;
    });
  };
  return { commands, load };
}

/** The menu of commands over the input, while the first word of the message is one. */
export function useCommandMenu({
  input,
  text,
  setText,
  commands,
  load,
}: {
  input: RefObject<HTMLTextAreaElement>;
  text: string;
  setText(text: string): void;
  commands: ChatCommand[] | null;
  load(): void;
}) {
  const t = useT();
  const [typed, setTyped] = useState<string | null>(null);
  const [index, setIndex] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const items = typed && commands ? matching(commands, typed) : [];
  const loading = typed === "/" && commands === null;
  const open = typed !== null && (loading || items.length > 0);
  useEffect(() => {
    list.current?.querySelector(".is-on")?.scrollIntoView({ block: "nearest" });
  }, [index]);
  // Sent, or replaced from elsewhere.
  useEffect(() => {
    if (typed && !text.startsWith(typed)) setTyped(null);
  }, [text, typed]);

  const change = (el: HTMLTextAreaElement) => {
    const now = commandAt(el.value, el.selectionStart);
    if (now) load();
    setTyped(now);
    setIndex(0);
  };
  const pick = (command: ChatCommand) => {
    const rest = text.slice(typed!.length).replace(/^\S*\s*/, "");
    setText(`${command.name} ${rest}`);
    setTyped(null);
    const caret = command.name.length + 1;
    requestAnimationFrame(() => {
      input.current?.focus();
      input.current?.setSelectionRange(caret, caret);
    });
  };
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (!open || composing(e.nativeEvent)) return false;
    if (e.key === "Escape") setTyped(null);
    else if ((e.key === "ArrowDown" || e.key === "ArrowUp") && items.length > 0) {
      setIndex((index + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length);
    } else if ((e.key === "Enter" || e.key === "Tab") && !e.shiftKey && items[index]) {
      // Written out in full: Enter sends it.
      if (e.key === "Enter" && items[index].name === typed) {
        setTyped(null);
        return false;
      }
      pick(items[index]);
    } else return false;
    e.preventDefault();
    e.stopPropagation();
    return true;
  };
  const menu = open && (
    <div className="ctx-menu chat-commands" ref={list} role="listbox" onMouseDown={(e) => e.preventDefault()}>
      {loading && <small>{t("common.pleaseWait")}</small>}
      {items.map((command, i) => (
        <button
          key={command.name}
          role="option"
          aria-selected={i === index}
          className={i === index ? "is-on" : ""}
          title={command.description || undefined}
          onClick={() => pick(command)}
        >
          <span className="chat-command-name">{command.name}</span>
          {command.hint && <span className="chat-command-hint">{command.hint}</span>}
          <span className="chat-command-about">{command.description}</span>
        </button>
      ))}
    </div>
  );
  return { menu, change, onKey, close: () => setTyped(null) };
}
