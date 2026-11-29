import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { Button } from "../surface/Button";
import { NavIcon } from "../surface/SurfaceNav";
import { useInlineRename } from "../useInlineRename";
import { InstructionsDialog } from "./InstructionsDialog";
import "./page-archive.css";

export type PageChange = { title?: string; archived?: boolean };
export type ChangedPage = { id: string; route: string; title: string; archived_at: string | null };

// PATCH /api/pages/{id}: the one write for rename, archive and restore. the server's refusal text is the error.
export async function patchPage(id: string, change: PageChange): Promise<ChangedPage> {
  const response = await fetch(`/api/pages/${encodeURIComponent(id)}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(change) });
  if (!response.ok) throw new Error((await response.text()) || `the page did not change (${response.status})`);
  return await response.json() as ChangedPage;
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error);
// a held Enter repeats on whatever control the last press focused (Undo, then the title): only the first press acts
const ignoreRepeat = (event: KeyboardEvent) => { if (event.repeat && event.key === "Enter") { event.preventDefault(); return true; } return false; };

/** Rename and archive one page: a click-to-edit title plus the writes. A blank or unchanged title is not sent. */
export function usePageEdit(page: { id: string; title: string }, onChanged: (page: ChangedPage) => void) {
  const rename = useInlineRename();
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const run = async (change: PageChange) => {
    setPending(true); setError(null);
    try { onChanged(await patchPage(page.id, change)); return true; } catch (caught) { setError(message(caught)); return false; } finally { setPending(false); }
  };
  // the control that started the rename gets focus back when the editor closes (enter, esc, or blur)
  const opener = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (rename.editing || !opener.current) return;
    if (opener.current.isConnected && document.activeElement === document.body) opener.current.focus();
    opener.current = null;
  }, [rename.editing]);
  const startRename = () => {
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    rename.start(page.title, (value) => {
      const title = value.trim();
      if (title && title !== page.title) void run({ title });
    });
  };
  const input = (label: string) => <input className="page-title-edit" aria-label={label} maxLength={200} {...rename.bind()} />;
  return { editing: rename.editing, input, startRename, archive: () => run({ archived: true }), restore: () => run({ archived: false }), error, pending };
}

// the undo line waits this long once the pointer and focus leave it; "restored" is a short confirmation
const UNDO_MS = 10_000;
const RESTORED_MS = 4_000;
type UndoNotice = { id: string; title: string; kind: "archived" | "undoing" | "failed" | "restored"; reason?: string; motion: boolean };

/** The line after "Archive page": it names the page, says where archived pages live, and undoes with the restore PATCH.
 * Focus lands on Undo; after a restore it goes back to the page title (`home`). A failed undo keeps the page archived and offers a retry. */
function useArchiveUndo(page: { id: string; archived_at?: string | null }, onChanged: (page: ChangedPage) => void, home: RefObject<HTMLButtonElement | null>) {
  const [notice, setNotice] = useState<UndoNotice | null>(null);
  const [held, setHeld] = useState(false);
  const sending = useRef(false);
  const action = useRef<HTMLButtonElement>(null);
  const line = useRef<HTMLDivElement>(null);
  const describedBy = `page-archive-undo-${useId()}`;
  const shown = notice?.id === page.id ? notice : null;
  // the line keeps its last words while it fades out; inert hides them from focus and screen readers
  const last = useRef<UndoNotice | null>(null);
  if (shown) last.current = shown;
  const view = shown ?? last.current;
  useEffect(() => { if (shown?.kind === "archived") action.current?.focus(); }, [shown?.kind]);
  // the ArchivedBar under the header has the same restore: the line sits just below it, so both stay in view
  useLayoutEffect(() => {
    const bar = document.querySelector(".page-archived-bar");
    line.current?.style.setProperty("top", bar ? `${bar.getBoundingClientRect().bottom}px` : "");
  });
  // restored from the ArchivedBar: "Archived ... Undo" is no longer true, so the line closes
  const wasArchived = useRef(Boolean(page.archived_at));
  useEffect(() => {
    const archivedNow = Boolean(page.archived_at);
    if (wasArchived.current && !archivedNow && (shown?.kind === "archived" || shown?.kind === "failed")) {
      if (line.current?.contains(document.activeElement)) home.current?.focus();
      setNotice(null);
    }
    wasArchived.current = archivedNow;
  }, [page.archived_at]);
  useEffect(() => {
    if (!shown || held || shown.kind === "undoing") return;
    const timer = setTimeout(() => setNotice(null), shown.kind === "restored" ? RESTORED_MS : UNDO_MS);
    return () => clearTimeout(timer);
  }, [shown, held]);
  // motion follows the last action: a keyboard Undo or Esc closes the line at once, with no exit motion
  const undo = async (motion: boolean) => {
    if (!shown || sending.current) return;
    sending.current = true;
    setNotice({ ...shown, kind: "undoing", motion });
    try {
      onChanged(await patchPage(shown.id, { archived: false }));
      home.current?.focus();
      setNotice({ ...shown, kind: "restored", motion });
    } catch (caught) {
      setNotice({ ...shown, kind: "failed", reason: message(caught), motion });
    } finally { sending.current = false; }
  };
  const close = () => { if (last.current) last.current = { ...last.current, motion: false }; setNotice(null); setHeld(false); home.current?.focus(); };
  const archived = (title: string, motion: boolean) => setNotice({ id: page.id, title, kind: "archived", motion });
  // the line mounts on the first archive; focus on Undo reads the words through aria-describedby
  // title="" stops the crumb's native tooltip (its title attribute) from showing over the line
  const node = view && <div ref={line} className="page-archive-undo" role="status" title="" data-open={shown ? "" : undefined} data-motion={view?.motion ? "" : undefined} inert={!shown}
    onPointerEnter={() => setHeld(true)} onPointerLeave={() => setHeld(false)}
    onFocus={() => setHeld(true)} onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setHeld(false); }}
    onKeyDown={(event) => { if (ignoreRepeat(event)) return; if (event.key === "Escape" && shown) { event.preventDefault(); event.stopPropagation(); close(); } }}>
    {view.kind === "restored" ? <span>Restored {view.title}.</span> : <>
      <span id={describedBy}>{view.kind === "failed" ? `Could not undo: ${view.reason}. The page is still archived.` : <><strong>Archived {view.title}.</strong> Find it later in Pages, under archived pages.</>}</span>
      <Button ref={action} aria-describedby={describedBy} aria-disabled={view.kind === "undoing" || undefined} onClick={(event) => void undo(event.detail > 0)}>{view.kind === "failed" ? "Try again" : view.kind === "undoing" ? "Undoing…" : "Undo"}</Button>
    </>}
  </div>;
  return { archived, node };
}

/** The page header crumb: the page title opens "Rename page", "Archive page" and "Edit instructions". home has no menu: it cannot be archived. */
export function PageCrumbMenu({ page, onChanged, canWrite = false, readOnlyReason }: { page: { id: string; title: string; archived_at?: string | null }; onChanged: (page: ChangedPage) => void; canWrite?: boolean; readOnlyReason?: string }) {
  const edit = usePageEdit(page, onChanged);
  const [open, setOpen] = useState(false);
  const [instructions, setInstructions] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const undo = useArchiveUndo(page, onChanged, trigger);
  const archive = async (motion: boolean) => { const title = page.title; if (await edit.archive()) undo.archived(title, motion); };
  useEffect(() => {
    if (!open) return;
    menu.current?.querySelector<HTMLElement>("button")?.focus();
    const outside = (event: Event) => { if (event.target instanceof Node && !menu.current?.contains(event.target) && !trigger.current?.contains(event.target)) setOpen(false); };
    document.addEventListener("click", outside);
    return () => document.removeEventListener("click", outside);
  }, [open]);
  const keys = (event: KeyboardEvent) => {
    if (ignoreRepeat(event)) return;
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setOpen(false); trigger.current?.focus(); }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const items = [...menu.current?.querySelectorAll<HTMLElement>("button") ?? []];
      const at = items.indexOf(document.activeElement as HTMLElement);
      items[(at + (event.key === "ArrowDown" ? 1 : items.length - 1)) % items.length]?.focus();
    }
  };
  const choose = (action: () => void) => { setOpen(false); action(); };
  // enter or esc unmounts the editor and drops focus to <body>: hand it back to the title
  const wasEditing = useRef(false);
  useEffect(() => {
    if (edit.editing) { wasEditing.current = true; return; }
    if (wasEditing.current && document.activeElement === document.body) trigger.current?.focus();
    wasEditing.current = false;
  }, [edit.editing]);
  if (edit.editing) return edit.input("page title");
  // the dialog sits outside the menu's span: the menu's Esc handler would otherwise swallow the dialog's Esc
  return <><span className="page-crumb-menu" onKeyDown={keys}>
    <button ref={trigger} type="button" className="page-crumb-button" title={page.title} aria-haspopup="true" aria-expanded={open} aria-controls={open ? "page-actions" : undefined} aria-busy={edit.pending || undefined} onClick={() => setOpen((value) => !value)}>{page.title}<NavIcon d="M4 6l4 4 4-4" /></button>
    {open && <div className="page-actions" id="page-actions" ref={menu} role="group" aria-label={`${page.title} actions`}>
      <button type="button" onClick={() => choose(edit.startRename)}>Rename page</button>
      {/* a pointer click (detail > 0) gets the line's enter motion; a keyboard archive does not */}
      <button type="button" onClick={(event) => { const motion = event.detail > 0; choose(() => void archive(motion)); }}>Archive page</button>
      <button type="button" onClick={() => choose(() => setInstructions(true))}>Edit instructions</button>
    </div>}
    {edit.error && <span className="page-edit-error" role="alert">{edit.error}</span>}
  </span>
  {undo.node}
  {instructions && <InstructionsDialog pageId={page.id} opener={trigger} canWrite={canWrite} readOnlyReason={readOnlyReason} onClose={() => setInstructions(false)} />}
  </>;
}

/** Shown on an archived page's route: the page still works, and one click restores it to Pages and the palette. */
export function ArchivedBar({ page, onChanged }: { page: { id: string; title: string }; onChanged: (page: ChangedPage) => void }) {
  const edit = usePageEdit(page, onChanged);
  return <div className="page-archived-bar" role="status">
    <span>archived</span><span aria-hidden="true">·</span>
    <button type="button" className="link-button" aria-label={`restore ${page.title}`} aria-busy={edit.pending || undefined} onClick={() => { if (!edit.pending) void edit.restore(); }}>restore</button>
    <span className="page-archived-note">hidden from Pages and search; its records and versions are kept</span>
    {edit.error && <span className="page-edit-error" role="alert">{edit.error}</span>}
  </div>;
}
