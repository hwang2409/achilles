import { useEffect, useRef, type ReactNode } from "react";
import { ButtonLink } from "../surface/Button";
import { ModuleState } from "../surface/ModuleState";
import { chatsRoute, surfaceHref } from "../surface/routes";
import { explainsItself, type ActiveChatState } from "../useActiveChat";
import { TOO_MANY_CHATS } from "../zeta/session";
import { WRITE_SURFACE } from "../writeSurfaces";

// shared words for a chat that cannot be shown; the session reader imports them too, so both say the same thing
export const CHAT_MISSING_TITLE = "Chat not found";
export const CHAT_MISSING_LINE = "This chat no longer exists.";
export const CHAT_UNREADABLE_TITLE = "This chat can't be opened here.";
export const CHAT_UNREADABLE_DETAIL = "Zeta lists this chat but could not read its messages here.";

/**
 * Why the chat surface shows no working chat. `refused`: no room for another open chat (`parked`: this tab keeps the
 * most chats running; `resident`: zeta is full); `busy`: another chat's turn runs; `create`: a new chat could not be
 * made; `error`: any other reason the chat did not open (raw text kept for Details; sessionId: the chat it tried).
 */
export type OpenFailure =
  | { kind: "missing" }
  | { kind: "page-missing" }
  | { kind: "refused"; limit: "parked" | "resident" }
  | { kind: "busy"; sessionId: string | null }
  | { kind: "error"; error: string; sessionId?: string }
  | { kind: "create"; error: string };

/**
 * The one classifier of a chat that cannot open: each phase of the active chat is decided here, a working chat (or
 * one still loading) to null and every other to one kind. A new phase fails the build until it gets its decision.
 */
export function openFailure(state: ActiveChatState, creationError: string | null): OpenFailure | null {
  if (creationError) return { kind: "create", error: creationError };
  switch (state.phase) {
    case "loading":
    case "empty":
    case "ready":
      return null;
    case "missing":
      return { kind: "missing" };
    case "busy":
      return state.parked ? { kind: "refused", limit: "parked" } : { kind: "busy", sessionId: state.busySessionId };
    case "error":
      return state.error === "page not found" ? { kind: "page-missing" } : state.error === TOO_MANY_CHATS ? { kind: "refused", limit: "resident" } : { kind: "error", error: state.error, ...(state.sessionId ? { sessionId: state.sessionId } : {}) };
    default: {
      const _exhaustive: never = state;
      return _exhaustive;
    }
  }
}

type Ways = { retry: ReactNode; newChat: ReactNode; discard: ReactNode };
/**
 * Per kind: the header title when the chat's own title is not known, and the frame's sentence and ways on. A notice
 * kind (refused, busy) shows the notice the app hands in, with its own sentence and actions.
 */
const FRAMES: Record<OpenFailure["kind"], { title: string; body: "notice" | { line: string; actions: (ways: Ways) => ReactNode } }> = {
  missing: { title: CHAT_MISSING_TITLE, body: { line: CHAT_MISSING_LINE, actions: (ways) => <>{ways.newChat}<ButtonLink href={surfaceHref(chatsRoute.path)}>Back to chats</ButtonLink></> } },
  "page-missing": { title: "Page not found", body: { line: "This page no longer exists.", actions: (ways) => <><ButtonLink href="/">Go home</ButtonLink>{ways.newChat}</> } },
  error: { title: "Chat not opened", body: { line: "This chat could not be opened", actions: (ways) => <>{ways.retry}{ways.newChat}</> } },
  create: { title: "New chat", body: { line: "This chat could not be created", actions: (ways) => <>{ways.retry}{ways.discard}</> } },
  refused: { title: "Chat not opened", body: "notice" },
  busy: { title: "Chat not opened", body: "notice" },
};

/** The header title of a failed open when the chat's own title is not known. */
export const failureTitle = (failure: OpenFailure) => FRAMES[failure.kind].title;

type Props = {
  failure: OpenFailure;
  canWrite: boolean;
  /** a Try again runs (the frame stays, so focus stays on the pressed button) */
  trying: boolean;
  onRetry: () => void;
  onNewChat: () => void;
  onDiscard: () => void;
  /** messages typed for a new chat that could not be made: shown so the user sees they are safe */
  kept: readonly string[];
  /** the notice of a notice kind (refused, busy), with its own sentence and actions */
  notice: ReactNode;
  /** the page's own surface, docked beside the frame (a page whose chat is refused still shows the page) */
  surface?: ReactNode;
};

/**
 * The one frame for a chat that cannot open: the chat frame stays (the header above keeps its crumb and title), one plain
 * sentence says what happened, a raw reason waits behind Details (achilles's own instruction shows at once), and the ways
 * on for that kind follow.
 */
export function ChatOpenFailure({ failure, canWrite, trying, onRetry, onNewChat, onDiscard, kept, notice, surface }: Props) {
  // focus that the chat's content took with it (or a cold open) lands on the sentence, not the page body; a control
  // the user is on (the sidebar row, the pressed Try again, the create Try again's autofocus) keeps it
  const frame = useRef<HTMLElement>(null);
  useEffect(() => {
    if (document.activeElement !== document.body) return;
    const heading = frame.current?.querySelector<HTMLElement>(".module-state h2");
    heading?.setAttribute("tabindex", "-1");
    (heading ?? frame.current?.querySelector<HTMLElement>(".limit-state"))?.focus({ preventScroll: true });
  }, [failure.kind]);
  const body = FRAMES[failure.kind].body;
  const raw = failure.kind === "error" || failure.kind === "create" ? failure.error : null;
  const create = failure.kind === "create";
  const button = (label: string, run: () => void, surface: string) =>
    <button type="button" className="ui-button" data-write-surface={surface} onClick={run} disabled={!canWrite}>{label}</button>;
  // aria-disabled, not disabled: a disabled button drops keyboard focus to the page body
  const ways: Ways = {
    retry: <button type="button" className="ui-button" data-write-surface={create ? WRITE_SURFACE.createRetry : undefined} autoFocus={create}
      aria-disabled={trying || (create && !canWrite) || undefined} onClick={() => { if (!trying && (!create || canWrite)) onRetry(); }}>{trying ? "Trying…" : "Try again"}</button>,
    newChat: button("New chat", onNewChat, WRITE_SURFACE.missingNewChat),
    discard: button("Start over", onDiscard, WRITE_SURFACE.createDiscard),
  };
  return <div className={surface ? "page-view docked" : "page-view"}>{surface}<div className="page-chat"><div className="page-chat-surface"><section ref={frame} className="transcript chat-open-failed">
    {body === "notice" ? notice : <ModuleState kind="failed" title={body.line} detail={raw && explainsItself(raw) ? raw : undefined}>
      {raw && !explainsItself(raw) && <details><summary>Details</summary><p>{raw}</p></details>}
      {kept.map((text, index) => <figure key={index} className="kept-message"><figcaption>Kept, not sent</figcaption><blockquote>{text}</blockquote></figure>)}
      <div className="module-state-actions">{body.actions(ways)}</div>
    </ModuleState>}
  </section></div></div></div>;
}
