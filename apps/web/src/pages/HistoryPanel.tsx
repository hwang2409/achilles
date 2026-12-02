import { useEffect, useRef, useState } from "react";
import { Button } from "../layout/Button";
import { useCredential } from "./PageCanvas";
import type { PageDetail } from "./pageDetailOwner";
import { PagePanel, PanelNote } from "./PagePanel";

type CodeRevision = { version: number; created_at: string; active: boolean; failed: boolean; stale: boolean; restored_from: number | null };
type ToolVersion = { name: string; version: number; created_at: string; active: boolean; restored_from: number | null };
type Versions = { code: CodeRevision[]; tools: ToolVersion[] };
type Note = { text: string; error: boolean } | null;

export const TOOL_RESTORE_REASON = "Restoring a tool needs create mode.";
const stamp = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
const when = (at: string) => Number.isNaN(Date.parse(at)) ? "" : stamp.format(new Date(at));

/**
 * The page's code revisions and tool versions. A restore appends a copy as a new revision and sends the revision this
 * list showed as current (`expected_version`): if the page changed meanwhile, the server refuses (409) and the list reloads.
 * `changed` reads the page again behind the panel: after a restore, and after a refusal that means it changed elsewhere.
 */
export function HistoryPanel({ page, close, changed }: { page: PageDetail; close: () => void; changed: () => void }) {
  const credential = useCredential(page.id, 0);
  const body = useRef<HTMLDivElement>(null);
  const noteRef = useRef<HTMLParagraphElement>(null);
  const [versions, setVersions] = useState<Versions | null>(null);
  const [note, setNote] = useState<Note>(null);
  const [busy, setBusy] = useState(false);
  const [loads, setLoads] = useState(0);
  // the one row waiting for its confirm; restore asks once before it writes
  const [pending, setPending] = useState<string | null>(null);
  const refocus = useRef<string | null>(null);
  const ready = credential !== "loading" && credential !== "error";
  const auth = { Authorization: `Bearer ${credential}` };

  useEffect(() => {
    // focus the row's confirm when it opens, and its Restore again when it closes
    const key = pending ?? refocus.current;
    refocus.current = null;
    if (key) body.current?.querySelector<HTMLElement>(`[data-row="${CSS.escape(key)}"] button`)?.focus();
  }, [pending]);
  const cancelPending = () => { refocus.current = pending; setPending(null); };

  useEffect(() => {
    if (!ready) return;
    const work = new AbortController();
    fetch(`/api/pages/${encodeURIComponent(page.id)}/versions`, { headers: auth, cache: "no-store", signal: work.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(`Could not load history (${response.status}).`);
        setVersions(await response.json() as Versions);
      })
      .catch((error) => { if (!work.signal.aborted) setNote({ text: error instanceof Error ? error.message : String(error), error: true }); });
    return () => work.abort();
  }, [page.id, credential, loads]);

  const restore = async (label: string, url: string, version: number, expected: number | undefined) => {
    setPending(null);
    setBusy(true);
    try {
      const response = await fetch(url, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ version, expected_version: expected }) });
      if (response.ok) {
        const answer = await response.json() as { version: number };
        setNote({ text: `Restored ${label} ${version} as ${label} ${answer.version}.`, error: false });
        changed();
      } else if (response.status === 409) {
        setNote({ text: "The page changed since this list loaded. The list is updated; try again.", error: true });
        changed();
      } else {
        const answer = await response.json().catch(() => ({})) as { error?: { hint?: string } };
        setNote({ text: answer.error?.hint ?? `Could not restore (${response.status}).`, error: true });
        if (response.status === 403) changed();
      }
    } catch {
      setNote({ text: "Could not restore: achilles is not reachable.", error: true });
    } finally {
      setBusy(false);
      setLoads((value) => value + 1);
      focusNote.current = true;
    }
  };
  // the confirm row is gone; the note says what happened, at the top of a long list. it is hidden while empty, so
  // focus moves once the note has rendered its text
  const focusNote = useRef(false);
  useEffect(() => {
    if (!focusNote.current) return;
    focusNote.current = false;
    noteRef.current?.focus();
  }, [note, loads]);

  const restoreButton = (key: string, label: string, row: { active: boolean; version: number }, locked = false) => row.active
    ? <span className="history-current">current</span>
    : <Button className="btn" aria-label={`Restore ${label} ${row.version}`} aria-disabled={busy || locked || undefined} title={locked ? TOOL_RESTORE_REASON : undefined}
      onClick={() => { if (!busy && !locked) setPending(key); }}>Restore</Button>;
  const confirmRow = (key: string, label: string, version: number, run: () => void) => <li key={version} data-row={key} className="history-row history-confirm">
    <span id={`${key}-ask`}>Restore {label} {version}? This adds a new {label}; the current one stays in history.</span>
    <Button className="btn primary" aria-describedby={`${key}-ask`} onClick={run}>Restore</Button>
    <Button className="btn" onClick={cancelPending}>Cancel</Button>
  </li>;
  const toolNames = [...new Set(versions?.tools.map((row) => row.name))];
  const activeCode = versions?.code.find((row) => row.active)?.version;

  return <PagePanel title="History" close={close} onEscape={() => { if (pending) cancelPending(); else close(); }}>
    <div ref={body} className="history-panel">
      <p className="panel-hint">Restore adds a new revision. Nothing is deleted.</p>
      <PanelNote ref={noteRef} note={note ?? (credential === "error" ? { text: "Could not open this page's history.", error: true } : null)} />
      {!versions && !note && credential !== "error" && <p role="status" className="panel-hint">Loading history…</p>}
      {versions && <>
        <section aria-labelledby="history-code">
          <h3 id="history-code">Page</h3>
          {versions.code.length === 0 ? <p className="panel-hint">This page has no code yet.</p>
            : <ol>{versions.code.map((row) => {
              const key = `code-${row.version}`;
              if (pending === key) return confirmRow(key, "revision", row.version,
                () => void restore("revision", `/api/pages/${encodeURIComponent(page.id)}/code/restore`, row.version, activeCode));
              return <li key={row.version} data-row={key} className="history-row">
                <span className="history-version">Revision {row.version}</span>
                <span className="history-detail">{row.restored_from ? `restored from revision ${row.restored_from}` : row.stale ? "skipped: the page changed" : row.failed ? "build failed" : ""}</span>
                <time dateTime={row.created_at}>{when(row.created_at)}</time>
                {row.failed || row.stale ? null : restoreButton(key, "revision", row)}
              </li>;
            })}</ol>}
        </section>
        {!page.create_mode && toolNames.length > 0 && <p className="panel-hint" role="note">{TOOL_RESTORE_REASON}</p>}
        {toolNames.map((name) => {
          const rows = versions.tools.filter((row) => row.name === name);
          const active = rows.find((row) => row.active)?.version;
          return <section key={name} aria-label={`Tool ${name}`}>
            <h3>Tool <code>{name}</code></h3>
            <ol>{rows.map((row) => {
              const key = `tool-${name}-${row.version}`;
              if (pending === key) return confirmRow(key, "version", row.version,
                () => void restore("version", `/api/pages/${encodeURIComponent(page.id)}/tools/${encodeURIComponent(name)}/rollback`, row.version, active));
              return <li key={row.version} data-row={key} className="history-row">
                <span className="history-version">Version {row.version}</span>
                <span className="history-detail">{row.restored_from ? `restored from version ${row.restored_from}` : ""}</span>
                <time dateTime={row.created_at}>{when(row.created_at)}</time>
                {restoreButton(key, "version", row, !page.create_mode)}
              </li>;
            })}</ol>
          </section>;
        })}
      </>}
    </div>
  </PagePanel>;
}
