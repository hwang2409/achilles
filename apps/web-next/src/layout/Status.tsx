import { useState, useSyncExternalStore } from "react";
import { Button } from "./Button";
import type { Connection, ConnectionState } from "../zeta/connection";

export const useConnection = (connection: Connection) => useSyncExternalStore(connection.subscribe, () => connection.state);

/** What one connection state means, said once: the status bar shows `word`, the banner and Home show `detail` and `action`. */
export type ConnectionView = { word: string; problem: boolean; detail: string | null; action: "retry" | "take" | null };

const FAILURES: Partial<Record<ConnectionState["phase"], [word: string, detail: string]>> = {
  not_running: ["zeta is not running", "start zeta serve, and this page connects by itself."],
  unresponsive: ["zeta is not responding", "this page tries again by itself."],
  incompatible: ["zeta version mismatch", "this zeta version is not compatible with achilles."],
  controller_taken: ["zeta is full", "too many tabs or apps are connected. close one, and this page reconnects by itself."],
};

export function connectionView(state: ConnectionState): ConnectionView {
  if (state.phase === "connected") {
    return state.authority === "controller" ? { word: "connected", problem: false, detail: null, action: null }
      : { word: "read-only · zeta is full", problem: true, detail: "this tab shows updates but cannot act. close another zeta tab, then take control.", action: "take" };
  }
  if (state.phase === "connecting" && !state.lost) return { word: "connecting", problem: false, detail: null, action: null };
  const tries = state.attempt > 0 ? ` tried ${state.attempt} time${state.attempt === 1 ? "" : "s"}.` : "";
  if (state.phase === "auth_failed") {
    const detail = state.reason === "origin" ? `restart zeta serve with --ws-origin ${location.origin}.` : "zeta rejected this browser connection.";
    return { word: "zeta refused this page", problem: true, detail: detail + tries, action: "retry" };
  }
  const [word, detail] = FAILURES[state.phase] ?? ["reconnecting", "the connection to zeta was lost. this page reconnects by itself."];
  return { word: state.phase === "connecting" ? "reconnecting" : word, problem: true, detail: detail + tries, action: "retry" };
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
    <p><span className="attention">{view.word}.</span> {view.detail}{feedback && ` ${feedback}`}</p>
    {view.action === "take" ? <Button className="btn" aria-disabled={working || undefined} onClick={() => void take()}>{working ? "Taking control…" : "Take control"}</Button>
      : view.action === "retry" && <Button className="btn" onClick={() => connection.retryNow()}>Retry now</Button>}
  </div>;
}

/** The shown page's create mode (home's on any tab that is not a page): `on` null until it is read. */
export type StatusMode = { on: boolean | null; title: string; pending: boolean; toggle: () => void };

export function Status({ view, readOnly, approvals, mode }: { view: ConnectionView; readOnly: boolean; approvals: number; mode: StatusMode }) {
  return <footer className="status" aria-label="Workspace status">
    {/* narrow widths hide "controller", the usual case; read-only stays */}
    {!view.problem && view.word === "connected" && <span className={readOnly ? undefined : "context"}>{readOnly ? "read-only" : "controller"}</span>}
    <span className="grow" />
    {/* while it is on, create mode shows here on every tab and turns off with one click; a change is announced */}
    <span className="mode-state" role="status">{mode.on
      ? <Button className="mode" aria-pressed="true" aria-disabled={mode.pending || undefined} title="Turn off create mode (Ctrl or Command+.)"
        onClick={mode.toggle}>create mode · {mode.title}</Button>
      : mode.on === false && <span className="sr-only">create mode off · {mode.title}</span>}</span>
    {approvals > 0 && <span className="attention">{approvals} {approvals === 1 ? "approval" : "approvals"}</span>}
    <span className={view.problem ? "attention" : undefined} role="status">{view.word}</span>
  </footer>;
}
