import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Button } from "./Button";
import type { Connection, ConnectionState } from "../zeta/connection";
import { serverReach } from "./serverReach";
import { shellRefusal } from "../shell";

export const useConnection = (connection: Connection) => useSyncExternalStore(connection.subscribe, () => connection.state);

/** What one connection state means, said once: the status bar shows `word`, the banner and Home show `detail` and `action`. */
export type ConnectionView = { word: string; problem: boolean; detail: string | null; action: "retry" | "take" | null };

const FAILURES: Partial<Record<ConnectionState["phase"], [word: string, detail: string]>> = {
  not_running: ["Zeta is not running", "Start zeta with the command below, and this page connects by itself."],
  unresponsive: ["Zeta is not responding", "This page tries again by itself."],
  incompatible: ["Zeta version mismatch", "This zeta version is not compatible with achilles."],
  controller_taken: ["Zeta is full", "Too many tabs or apps are connected. Close one, and this page reconnects by itself."],
};

export function connectionView(state: ConnectionState): ConnectionView {
  if (state.phase === "connected") {
    return state.authority === "controller" ? { word: "connected", problem: false, detail: null, action: null }
      : { word: "Read-only · zeta is full", problem: true, detail: "This tab shows updates but cannot act. Close another zeta tab, then take control.", action: "take" };
  }
  if (state.phase === "connecting" && !state.lost) return { word: "connecting", problem: false, detail: null, action: null };
  const tries = state.attempt > 0 ? ` Tried ${state.attempt} time${state.attempt === 1 ? "" : "s"}.` : "";
  if (state.phase === "auth_failed") {
    const detail = state.reason === "origin" ? `Restart zeta serve with --ws-origin ${location.origin}.` : "Zeta rejected this browser connection.";
    return { word: "Zeta refused this page", problem: true, detail: detail + tries, action: "retry" };
  }
  const [word, detail] = FAILURES[state.phase] ?? ["Reconnecting", "The connection to zeta was lost. This page reconnects by itself."];
  return { word: state.phase === "connecting" ? "Reconnecting" : word, problem: true, detail: detail + tries, action: "retry" };
}

/** The connection problem and its one action. Home and the chat tab show it; the status bar says the same word. */
export function ConnectionNotice({ connection, view }: { connection: Connection; view: ConnectionView }) {
  const [feedback, setFeedback] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  if (!view.problem) return null;
  // aria-disabled, not disabled: a disabled button drops focus to body while it works.
  const take = async () => {
    if (working) return;
    setWorking(true);
    setFeedback(await connection.takeControl());
    setWorking(false);
  };
  return <div className="notice" role="status">
    <p><span className="attention">{view.word}.</span> {view.detail}{feedback && ` ${feedback}`}{connection.state.phase === "not_running" && <code>{connection.startCommand}</code>}</p>
    {view.action === "take" ? <Button className="btn" aria-disabled={working || undefined} onClick={() => void take()}>{working ? "Taking control…" : "Take control"}</Button>
      : view.action === "retry" && <Button className="btn" onClick={() => connection.retryNow()}>Retry now</Button>}
  </div>;
}

/** The shown page's create mode (home's on any tab that is not a page): `on` null until it is read. */
export type StatusMode = { pageId: string | null; on: boolean | null; title: string; pending: boolean; toggle: () => void };

/** What to announce: a change of one page's create mode, never the first read after a tab switch. */
function useModeAnnouncement({ pageId, on, title }: StatusMode) {
  const [said, say] = useState("");
  const last = useRef({ pageId, on });
  useEffect(() => {
    const before = last.current;
    last.current = { pageId, on };
    if (before.pageId === pageId && before.on !== null && on !== null && before.on !== on) say(`create mode ${on ? "on" : "off"} · ${title}`);
  }, [pageId, on]);
  return said;
}

export function Status({ view, readOnly, approvals, mode }: { view: ConnectionView; readOnly: boolean; approvals: number; mode: StatusMode }) {
  const said = useModeAnnouncement(mode);
  // zeta can be connected while the Achilles server is down: pages, the chat list, and page actions then fail
  const server = useSyncExternalStore(serverReach.subscribe, serverReach.getSnapshot);
  // the server refused a request: after a restart even its new shell token ("restarted"), or for another reason
  const refusal = useSyncExternalStore(shellRefusal.subscribe, shellRefusal.getSnapshot);
  const word = refusal === "restarted" ? "Achilles restarted" : refusal ? "Achilles refused this request"
    : server ? view.word : "Achilles server is not reachable";
  return <footer className="status" aria-label="Workspace status">
    <span className="status-page" title={mode.title}>{mode.title}</span>
    {server && !view.problem && view.word === "connected" && readOnly && <span>read-only</span>}
    {approvals > 0 && <span className="attention">{approvals} {approvals === 1 ? "approval" : "approvals"}</span>}
    {/* healthy is quiet: "connected" is only announced, so a screen reader still hears the recovery */}
    <span className={view.problem || !server || refusal ? "attention" : "sr-only"} role="status">{word}</span>
    {refusal && <Button className="mode" onClick={() => location.reload()}>Reload</Button>}
    {mode.on === null ? <span className="create-switch">Create mode <span className="create-word">Loading…</span></span>
      : <Button className="create-switch" role="switch" aria-label="Create mode" aria-checked={mode.on}
        aria-keyshortcuts="Control+. Meta+." aria-disabled={mode.pending || undefined}
        onClick={() => { if (!mode.pending) mode.toggle(); }}>
        <span>Create mode</span>
        <span className="create-track" aria-hidden="true" />
        <span className="create-word" aria-hidden="true">{mode.on ? "On" : "Off"}</span>
        <kbd aria-hidden="true">{/Mac|iPhone|iPad/.test(navigator.platform) ? "⌘." : "Ctrl+."}</kbd>
      </Button>}
    <span className="sr-only" role="status">{mode.on === null ? "Reading create mode…" : mode.pending ? "Saving create mode…" : ""}</span>
    <span className="sr-only" role="status">{said}</span>
  </footer>;
}
