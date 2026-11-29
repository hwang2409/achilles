import { useEffect, useRef, type ReactNode } from "react";
import { ButtonLink } from "../surface/Button";
import { ModuleState } from "../surface/ModuleState";
import { chatsRoute, surfaceHref } from "../surface/routes";
import { explainsItself } from "../useActiveChat";
import { TOO_MANY_CHATS } from "../zeta/session";
import { WRITE_SURFACE } from "../writeSurfaces";

// shared words for a chat that cannot be shown; the session reader imports them too, so both say the same thing
export const CHAT_MISSING_TITLE = "Chat not found";
export const CHAT_MISSING_LINE = "This chat no longer exists.";
export const CHAT_UNREADABLE_TITLE = "This chat can't be opened here.";
export const CHAT_UNREADABLE_DETAIL = "Zeta lists this chat but could not read its messages here.";

/**
 * Why the chat surface shows no working chat. `refused`: zeta has no room for another open chat; `create`: a new chat
 * could not be made; `error`: any other reason the chat did not open (raw text kept for Details).
 */
export type OpenFailure =
  | { kind: "missing" }
  | { kind: "page-missing" }
  | { kind: "refused" }
  | { kind: "error"; error: string }
  | { kind: "create"; error: string };

/** The one classifier of a chat that cannot open: every such state of the active chat maps to one kind, the rest to null. */
export function openFailure(state: { phase: string; error?: string }, creationError: string | null): OpenFailure | null {
  if (creationError) return { kind: "create", error: creationError };
  if (state.phase === "missing") return { kind: "missing" };
  if (state.phase !== "error") return null;
  const error = state.error ?? "";
  return error === "page not found" ? { kind: "page-missing" } : error === TOO_MANY_CHATS ? { kind: "refused" } : { kind: "error", error };
}

/** The header title of a failed open when the chat's own title is not known. */
export const failureTitle = (failure: OpenFailure) =>
  failure.kind === "missing" ? CHAT_MISSING_TITLE : failure.kind === "page-missing" ? "Page not found" : failure.kind === "create" ? "New chat" : "Chat not opened";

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
  /** the zeta-full notice, with its own actions */
  refusal: ReactNode;
};

/**
 * The one frame for a chat that cannot open: the chat frame stays (the header above keeps its crumb and title), one plain
 * sentence says what happened, a raw reason waits behind Details (achilles's own instruction shows at once), and the ways
 * on for that kind follow.
 */
export function ChatOpenFailure({ failure, canWrite, trying, onRetry, onNewChat, onDiscard, kept, refusal }: Props) {
  // focus that the chat's content took with it (or a cold open) lands on the sentence, not the page body; a control
  // the user is on (the sidebar row, the pressed Try again, the create Try again's autofocus) keeps it
  const frame = useRef<HTMLElement>(null);
  useEffect(() => {
    if (document.activeElement !== document.body) return;
    const heading = frame.current?.querySelector<HTMLElement>(".module-state h2");
    heading?.setAttribute("tabindex", "-1");
    heading?.focus({ preventScroll: true });
  }, [failure.kind]);
  const raw = failure.kind === "error" || failure.kind === "create" ? failure.error : null;
  const title = failure.kind === "missing" ? CHAT_MISSING_LINE : failure.kind === "page-missing" ? "This page no longer exists."
    : failure.kind === "create" ? "This chat could not be created" : "This chat could not be opened";
  const button = (label: string, run: () => void, surface?: string, write = false) =>
    <button type="button" className="ui-button" data-write-surface={surface} onClick={run} disabled={write && !canWrite}>{label}</button>;
  // aria-disabled, not disabled: a disabled button drops keyboard focus to the page body
  const retry = <button type="button" className="ui-button" data-write-surface={failure.kind === "create" ? WRITE_SURFACE.createRetry : undefined} autoFocus={failure.kind === "create"}
    aria-disabled={trying || (failure.kind === "create" && !canWrite) || undefined} onClick={() => { if (!trying && (failure.kind !== "create" || canWrite)) onRetry(); }}>{trying ? "Trying…" : "Try again"}</button>;
  return <div className="page-view"><div className="page-chat"><div className="page-chat-surface"><section ref={frame} className="transcript chat-open-failed">
    {failure.kind === "refused" ? refusal : <ModuleState kind="failed" title={title} detail={raw && explainsItself(raw) ? raw : undefined}>
      {raw && !explainsItself(raw) && <details><summary>Details</summary><p>{raw}</p></details>}
      {kept.map((text, index) => <figure key={index} className="kept-message"><figcaption>Kept, not sent</figcaption><blockquote>{text}</blockquote></figure>)}
      <div className="module-state-actions">
        {failure.kind === "missing" ? <>{button("New chat", onNewChat, WRITE_SURFACE.missingNewChat, true)}<ButtonLink href={surfaceHref(chatsRoute.path)}>Back to chats</ButtonLink></>
          : failure.kind === "page-missing" ? <><ButtonLink href="/">Go home</ButtonLink>{button("New chat", onNewChat, WRITE_SURFACE.missingNewChat, true)}</>
          : failure.kind === "create" ? <>{retry}{button("Start over", onDiscard, WRITE_SURFACE.createDiscard, true)}</>
          : <>{retry}{button("New chat", onNewChat, WRITE_SURFACE.missingNewChat, true)}</>}
      </div>
    </ModuleState>}
  </section></div></div></div>;
}
