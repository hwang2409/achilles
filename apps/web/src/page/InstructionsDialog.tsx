import { useEffect, useId, useState, type RefObject } from "react";
import { Dialog } from "../surface/Dialog";
import { READ_ONLY_REASON } from "../writeSurfaces";

type Instructions = { text: string; exists: boolean; updated_at: string | null };

const url = (pageId: string) => `/api/pages/${encodeURIComponent(pageId)}/instructions`;
const failure = async (response: Response, fallback: string) => (await response.text().catch(() => "")) || `${fallback} (${response.status})`;

// the page workspace's AGENTS.md, which zeta reads into a chat's prompt. the page's agent can edit the same file,
// so every open reads it from disk again; blank text deletes the file
export function InstructionsDialog({ pageId, opener, onClose, canWrite = false, readOnlyReason = READ_ONLY_REASON }: { pageId: string; opener: RefObject<HTMLElement | null>; onClose(): void; canWrite?: boolean; readOnlyReason?: string }) {
  const [saved, setSaved] = useState<Instructions | null>(null);
  const [text, setText] = useState("");
  const [note, setNote] = useState<{ text: string; error: boolean } | null>(null);
  const [saving, setSaving] = useState(false);
  const noteId = useId();
  useEffect(() => {
    let current = true;
    void fetch(url(pageId), { cache: "no-store" })
      .then(async (response) => { if (!response.ok) throw new Error(await failure(response, "could not load the instructions")); return response.json() as Promise<Instructions>; })
      .then((body) => { if (current) { setSaved(body); setText(body.text); } })
      .catch((caught) => { if (current) setNote({ text: caught instanceof Error ? caught.message : String(caught), error: true }); });
    return () => { current = false; };
  }, [pageId]);
  const dirty = saved !== null && text !== saved.text;
  const save = async () => {
    if (!canWrite || !saved || saving) return;
    setSaving(true);
    try {
      const response = await fetch(url(pageId), { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }) });
      if (!response.ok) { setNote({ text: await failure(response, "could not save the instructions"), error: true }); return; }
      const body = await response.json() as Instructions;
      setSaved(body); setText(body.text);
      setNote({ text: body.exists ? "Saved" : "Instructions removed", error: false });
    } catch { setNote({ text: "could not save: achilles is not reachable", error: true }); }
    finally { setSaving(false); }
  };
  const close = () => { if (!dirty || window.confirm("Discard your changes to the instructions?")) onClose(); };
  return <Dialog title="Page instructions" opener={opener} onClose={close} className="instructions-dialog" describedBy={noteId}
    onKeyDown={(event) => { if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); void save(); } }}>
    <div className="dialog-content instructions-content">
      <p id={noteId} className="instructions-hint">Zeta reads these from AGENTS.md in this page's workspace. Applies to new chats and to chats when you open them again.</p>
      {saved
        ? <textarea className="instructions-text" aria-label="Instructions" rows={14} value={text} readOnly={!canWrite} spellCheck onChange={(event) => { setText(event.target.value); setNote(null); }} />
        : !note && <p className="instructions-hint" role="status">Loading instructions…</p>}
      <div className="instructions-footer">
        <p className={note?.error ? "instructions-note instructions-error" : "instructions-note"} role={note?.error ? "alert" : "status"}>{note?.text}</p>
        {saved && canWrite && !text.trim() && saved.exists && <p className="instructions-hint" role="note">Empty text removes the instructions.</p>}
        {!canWrite && <p className="instructions-hint" role="note">{readOnlyReason}</p>}
        {canWrite && <button type="button" className="ui-button ui-button-primary" onClick={() => void save()} disabled={!dirty || saving} aria-keyshortcuts="Meta+Enter Control+Enter">{saving ? "Saving…" : "Save"}</button>}
      </div>
    </div>
  </Dialog>;
}
