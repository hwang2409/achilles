import { useEffect, useId, useRef, useState } from "react";
import { Button } from "../layout/Button";
import { PagePanel, PanelNote } from "./PagePanel";

type Instructions = { text: string; exists: boolean; updated_at: string | null; etag: string | null };

// the server's 409 when AGENTS.md is no longer the version this panel loaded (the page's agent wrote it)
const CHANGED_ON_DISK = "AGENTS.md changed on disk";
const DISCARD = "Discard your changes to the instructions?";

const url = (pageId: string) => `/api/pages/${encodeURIComponent(pageId)}/instructions`;
const failure = async (response: Response, fallback: string) => (await response.text().catch(() => "")) || `${fallback} (${response.status})`;

/**
 * The page workspace's AGENTS.md, which zeta reads into a chat's prompt. The page's agent can edit the same file, so
 * every open reads it from disk again, and a save sends the etag it loaded (`base`): a changed file is refused, not
 * overwritten. Blank text deletes the file.
 */
export function InstructionsPanel({ pageId, close }: { pageId: string; close: () => void }) {
  const [saved, setSaved] = useState<Instructions | null>(null);
  const [text, setText] = useState("");
  const [note, setNote] = useState<{ text: string; error: boolean } | null>(null);
  const [saving, setSaving] = useState(false);
  const [changed, setChanged] = useState(false);
  const [loads, setLoads] = useState(0);
  // a reload replaces the text (the old one is kept below), so the field is read-only until it lands: nothing typed meanwhile is lost
  const [reloading, setReloading] = useState(false);
  // the user's text a conflict Reload replaced, kept read-only below so it can be copied back
  const [kept, setKept] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const textRef = useRef<HTMLTextAreaElement>(null);
  const keepRef = useRef<HTMLButtonElement>(null);
  const hintId = useId();
  const askId = useId();
  useEffect(() => {
    let current = true;
    void fetch(url(pageId), { cache: "no-store" })
      .then(async (response) => { if (!response.ok) throw new Error(await failure(response, "Could not load the instructions")); return response.json() as Promise<Instructions>; })
      .then((body) => { if (current) { focusText.current = true; setSaved(body); setText(body.text); } })
      .catch((caught) => { if (current) setNote({ text: caught instanceof Error ? caught.message : String(caught), error: true }); })
      .finally(() => { if (current) setReloading(false); });
    return () => { current = false; };
  }, [pageId, loads]);
  // a fresh read puts focus in the text; the field renders only once the read lands
  const focusText = useRef(false);
  useEffect(() => {
    if (!focusText.current) return;
    focusText.current = false;
    textRef.current?.focus();
  }, [saved]);
  const dirty = saved !== null && text !== saved.text;
  const save = async () => {
    if (!saved || saving || !dirty) return;
    setSaving(true);
    const sent = text;
    try {
      const response = await fetch(url(pageId), { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: sent, base: saved.etag }) });
      if (!response.ok) {
        const message = await failure(response, "Could not save the instructions");
        const stale = response.status === 409 && message === CHANGED_ON_DISK;
        setChanged(stale);
        setNote({ text: stale ? "The instructions changed on disk. Reload to see them." : message, error: true });
        return;
      }
      const body = await response.json() as Instructions;
      // text typed while the save was in flight stays, and stays unsaved against the new etag
      setSaved(body); setText((now) => now === sent ? body.text : now); setKept(null);
      setNote({ text: body.exists ? "Saved" : "Instructions removed", error: false });
    } catch { setNote({ text: "Could not save: achilles is not reachable.", error: true }); }
    finally { setSaving(false); }
  };
  const reload = () => {
    // a second conflict keeps the earlier kept text too, unless the latest text already holds it
    if (dirty) setKept((earlier) => earlier === null || text.includes(earlier) ? text : `${earlier}\n\n${text}`);
    setChanged(false); setNote(null); setReloading(true); setLoads((count) => count + 1);
  };
  // closing loses unsaved text, so it asks in the panel first; Keep editing is the default
  const leave = () => { if (dirty || kept !== null) setAsking(true); else close(); };
  const keepEditing = () => { setAsking(false); textRef.current?.focus(); };
  useEffect(() => { if (asking) keepRef.current?.focus(); }, [asking]);
  return <PagePanel title="Instructions" close={leave} onEscape={asking ? keepEditing : leave} wide
    onKeyDown={(event) => { if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); void save(); } }}>
    <p id={hintId} className="panel-hint">Zeta reads these from AGENTS.md in this page's workspace. Applies to new chats and to chats when you open them again.</p>
    {saved
      ? <textarea ref={textRef} data-autofocus className="instructions-text" aria-label="Instructions" placeholder="How the agent should build and change this page" aria-describedby={hintId} rows={14} value={text} readOnly={reloading} spellCheck
        onChange={(event) => { setText(event.target.value); if (!changed) setNote(null); }} />
      : !note && <p className="panel-hint" role="status">Loading instructions…</p>}
    {kept !== null && <>
      <p className="panel-hint">Your text before the reload. It is not saved; copy what you need into the instructions.</p>
      <textarea className="instructions-text" aria-label="Your unsaved text" rows={6} value={kept} readOnly />
    </>}
    {asking ? <div className="panel-confirm" role="group" aria-labelledby={askId}>
      <span id={askId}>{DISCARD}</span>
      <Button className="btn primary" onClick={close}>Discard</Button>
      <Button ref={keepRef} className="btn" onClick={keepEditing}>Keep editing</Button>
    </div> : <div className="panel-actions">
      <PanelNote note={note} />
      {saved && !text.trim() && saved.exists && <p className="panel-hint" role="note">Empty text removes the instructions.</p>}
      {changed && <Button className="btn" onClick={reload}>Reload</Button>}
      {saved && <Button className="btn primary" onClick={() => void save()} aria-disabled={!dirty || saving || undefined} aria-keyshortcuts="Meta+Enter Control+Enter">
        {saving ? "Saving…" : "Save"}</Button>}
    </div>}
  </PagePanel>;
}
