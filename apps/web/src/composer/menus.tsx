import { useEffect, useMemo, useState, type KeyboardEvent } from "react";
import type { SlashCommandInfo } from "@fulcrum/zeta";
import { slashMatches } from "./commands";
import { createPathCompletion, type CompletePaths } from "./pathCompletion";

type Key = KeyboardEvent<HTMLTextAreaElement>;

/**
 * The "/" menu over the composer: arrows choose, tab or a click puts the command in the draft, enter runs it, escape
 * closes. Nothing runs without enter, so a command that changes the session (/compact, /model x) waits for the user.
 * `load` reads the session's commands once per slot, again after a failed read.
 */
export function useSlashMenu(id: string, draft: string, load: ((signal: AbortSignal) => Promise<SlashCommandInfo[] | null>) | undefined, edit: (draft: string) => void, submit: () => void) {
  const [commands, setCommands] = useState<{ load: typeof load; rows: SlashCommandInfo[] | null | "failed" } | null>(null);
  const known = commands && commands.load === load ? commands.rows : null;
  const wants = Boolean(load) && draft.startsWith("/") && (known === null || known === "failed");
  useEffect(() => {
    if (!wants || !load) return;
    const controller = new AbortController();
    load(controller.signal).then((rows) => rows, () => "failed" as const).then((rows) => { if (!controller.signal.aborted) setCommands({ load, rows }); });
    return () => controller.abort();
  }, [wants, load]);
  const [active, setActive] = useState(0);
  // the draft the user put there or moved the caret in: a draft set from outside (a refusal's restore, a reload, a chat
  // switch) opens no menu, so the reason under it stays visible; escape closes, typing reopens
  const [openFor, setOpenFor] = useState<string | null>(null);
  const rows = openFor === draft && Array.isArray(known) ? slashMatches(draft, known) : null;
  const current = rows ? Math.min(active, rows.length - 1) : 0;
  const [seen, setSeen] = useState(draft);
  if (seen !== draft) { setSeen(draft); setActive(0); if (openFor !== draft) setOpenFor(null); }
  const put = (next: string) => { setOpenFor(next); edit(next); };
  const optionId = (index: number) => `${id}-slash-${index}`;

  const onKeyDown = (event: Key): boolean => {
    if (!rows || event.nativeEvent.isComposing) return false;
    const move = (step: number) => setActive((current + step + rows.length) % rows.length);
    if (event.key === "ArrowDown") move(1);
    else if (event.key === "ArrowUp") move(-1);
    else if (event.key === "Escape") setOpenFor(null);
    else if (event.key === "Tab" && !event.shiftKey) put(`/${rows[current]!.name} `);
    else if (event.key === "Enter" && !event.shiftKey) { edit(`/${rows[current]!.name}`); submit(); }
    else return false;
    event.preventDefault();
    event.stopPropagation();
    return true;
  };
  const field = rows ? { "aria-controls": `${id}-slash`, "aria-expanded": true, "aria-activedescendant": optionId(current) } : {};
  const menu = rows && <div className="comp-list" id={`${id}-slash`} role="listbox" aria-label="commands">
    {rows.map((row, index) => <div key={row.name} id={optionId(index)} role="option" aria-selected={index === current}
      onMouseMove={() => setActive(index)} onMouseDown={(event) => event.preventDefault()} onClick={() => put(`/${row.name} `)}>
      <span className="mono">/{row.name}</span><span className="m">{row.description}</span>
    </div>)}
  </div>;
  return {
    onKeyDown, field, menu,
    /** the user typed `value` into the field */
    typed: setOpenFor,
    /** a caret move by key (`key`) or pointer (no key) means the user acts on this draft, so its menu may open */
    caretMoved: (key?: string) => { if (key === undefined || /^(Arrow|Home$|End$|Page)/.test(key)) setOpenFor(draft); },
  };
}

type PathList = Parameters<Parameters<typeof createPathCompletion>[1]>[0];
const caretText = (field: HTMLTextAreaElement) => field.selectionStart === field.selectionEnd ? field.value.slice(0, field.selectionStart) : null;

/** The `@path` list over the composer. Only a user edit or caret move (`sync`) asks zeta; a draft set from code closes it. */
export function usePathList(id: string, complete: CompletePaths | undefined, insert: (value: string, caret: number) => void) {
  const [list, setList] = useState<PathList>(null);
  const paths = useMemo(() => complete ? createPathCompletion(complete, setList) : null, [complete]);
  useEffect(() => () => paths?.close(), [paths]);
  const shown = paths ? list : null;
  const optionId = (index: number) => `${id}-path-${index}`;
  const note = shown && !shown.entries.length ? "no matching paths" : "";
  const choose = (field: HTMLTextAreaElement, index?: number) => {
    const chosen = paths?.choose(field.value, field.selectionStart, index);
    if (chosen) insert(chosen.value, chosen.caret);
  };
  const onKeyDown = (event: Key): boolean => {
    if (!paths || !shown || event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey) return false;
    if (event.key !== "Escape" && !shown.entries.length) return false; // an empty list owns only escape; enter still sends
    if (event.key === "ArrowDown" || event.key === "ArrowUp") paths.move(event.key === "ArrowDown" ? 1 : -1);
    else if (event.key === "Escape") paths.dismiss(caretText(event.currentTarget));
    else if ((event.key === "Enter" || event.key === "Tab") && !event.shiftKey) choose(event.currentTarget);
    else return false;
    event.preventDefault();
    event.stopPropagation(); // an open list owns these keys, not the send
    return true;
  };
  return {
    onKeyDown,
    sync: (field: HTMLTextAreaElement) => paths?.update(caretText(field)),
    close: () => paths?.close(),
    /** what an empty result says; the composer's status region announces it, since focus stays in the field */
    note,
    field: shown ? { "aria-controls": `${id}-paths`, "aria-expanded": true, ...(shown.entries.length ? { "aria-activedescendant": optionId(shown.active) } : {}) } : {},
    list: (field: () => HTMLTextAreaElement | null) => shown && <div className="comp-list" id={`${id}-paths`} role="listbox" aria-label="path completions">
      {shown.entries.map((entry, index) => <div key={entry.text} id={optionId(index)} role="option" aria-selected={index === shown.active}
        onMouseDown={(event) => event.preventDefault()} onClick={() => { const target = field(); if (target) choose(target, index); }}>
        <span className="mono">{entry.display}</span><span className="m">{entry.kind}</span>
      </div>)}
      {note && <div className="m" role="presentation">{note}</div>}
      {shown.truncated && <div className="m" role="presentation">more matches: keep typing</div>}
    </div>,
  };
}
