import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Button } from "../layout/Button";
import { ViewHeader } from "../layout/ViewHeader";
import { chatDestination, chatIdOf, settings, type Destination } from "../layout/destinations";
import { RouteLink, type OpenDestination } from "../layout/RouteLink";
import { ConnectionNotice, useConnection, type ConnectionView } from "../layout/Status";
import { Composer, type ComposerApproval, type ComposerHandle, type ComposerKeys } from "../composer/Composer";
import { draftStore } from "../composer/draftStore";
import { useComposerDelivery } from "../composer/useComposerDelivery";
import type { ComposerAccess } from "../composer/composerOwner";
import { newChatKey } from "../composer/chatCreation";
import { BuildReceipt } from "../pages/BuildReceipt";
import { useWrite } from "../pages/PagePanel";
import { archivedOn } from "../pages/PageView";
import type { BuiltPage } from "../pages/buildActivity";
import { createApprovalDecider, pendingApprovals } from "../zeta/approvals";
import { approvalHello, type ApprovalMode, type Connection, type ConnectionState } from "../zeta/connection";
import type { ActiveChatOwner, ActiveChatSnapshot } from "./activeChatOwner";
import type { ApiChat } from "./chatCatalogOwner";
import { ApprovalContext, type Approvals } from "./ApprovalActions";
import { authErrorRow, AuthRecoveryContext, type AuthRecoveryTarget } from "./AuthRecovery";
import { archiveChat, ChatMenu } from "./ChatMenu";
import { ChatTranscript } from "./ChatTranscript";
import { useActiveChat } from "./useActiveChat";

const noSubscribe = () => () => {};
/** A new chat starts on the home page. */
export const NEW_CHAT_PAGE = "home";
type Ready = Extract<ActiveChatSnapshot, { phase: "ready" }>;

// with no session named, the chat a first send just created on this page
const shownChat = (chat: ActiveChatSnapshot, sessionId: string | null, pageId: string | null): Ready | null => {
  const kept = chat.phase === "ready" ? chat : chat.phase === "loading" || chat.phase === "busy" || chat.phase === "offline" ? chat.previous : null;
  return kept && (kept.sessionId === sessionId || (sessionId === null && chat.phase === "ready" && kept.pageId === pageId)) ? kept : null;
};

function runStateLabel(phase: ActiveChatSnapshot["phase"], connectionPhase: ConnectionState["phase"], ready: Ready | null, sessionId: string | null): string {
  if (phase === "offline") return connectionPhase === "connecting" ? "Connecting" : "Offline";
  if (phase === "loading" || phase === "busy") return "Opening";
  if (phase === "missing" || phase === "error") return "Unavailable";
  if (!ready) return sessionId === null ? "Ready" : "Opening";
  if (pendingApprovals(ready.store).length) return "Awaiting approval";
  const { turn, endOutcome } = ready.store.getState();
  if (turn === "running") return "Running";
  if (endOutcome === "completed") return "Complete";
  if (endOutcome === "failed") return "Failed";
  if (endOutcome === "cancelled") return "Stopped";
  return ready.canWrite ? "Idle" : "Read-only";
}

/** Why this tab cannot write to the chat now, in the status bar's words when the connection is the cause. */
function writeReason(view: ConnectionView, chat: ActiveChatSnapshot, ready: Ready | null, access: ComposerAccess | null): string {
  if (view.problem) return view.word;
  if (access?.reason === "controlled_elsewhere") return "read-only · this chat is open in another tab or app";
  if (ready?.rebind) return "page tools refresh when the turn ends";
  if (ready && chat.phase === "ready" && !ready.canWrite) return "read-only";
  if (chat.phase === "missing") return chat.otherProject ? "read-only · this chat belongs to another project" : "read-only · this chat no longer exists";
  if (chat.phase === "error") return "this chat is not open";
  if (chat.phase === "busy") return "this chat opens when zeta has room";
  return "opening the chat";
}

/** An archived chat's tab: it still opens and sends (a send restores it); Restore puts it back in Chats at its old place. */
function ArchivedNotice({ sessionId, at }: { sessionId: string; at: string }) {
  const write = useWrite();
  return <div className="notice"><p>{archivedOn(at)} · hidden from Chats. A new message restores it.{write.error && <><br /><span role="alert">{write.error}</span></>}</p>
    <Button className="btn" aria-disabled={write.pending || undefined} onClick={() => void write.run(() => archiveChat(sessionId, false))}>{write.pending ? "Restoring…" : "Restore"}</Button>
  </div>;
}

/** A chat zeta no longer has: nothing to read or send, so instead of a composer it offers to take the row out of Chats. */
function GoneChat({ sessionId, archived }: { sessionId: string; archived: boolean }) {
  const write = useWrite();
  return <section className="empty"><div className="box">
    <h1>This chat no longer exists</h1>
    {!archived && <Button className="empty-action" aria-disabled={write.pending || undefined} onClick={() => void write.run(() => archiveChat(sessionId, true))}>{write.pending ? "Archiving…" : "Archive chat"}</Button>}
    {write.error && <p role="alert">{write.error}</p>}
  </div></section>;
}

/** A chat tab: the app's one active-chat owner follows the tab's session, so other tabs hold no session. A new-chat tab
 * becomes its chat's tab (`replace`) once its first send settles; its composer slot stays mounted until then. `row`: the
 * chat's catalog row (listed or archived), null while unknown. */
export function ChatWorkspace({ item, open, close, replace, owner, connection, view, keys, build, writable, row }: {
  item: Destination; open: OpenDestination; close: OpenDestination; writable: boolean; replace: (from: Destination, to: Destination) => void;
  owner: ActiveChatOwner; connection: Connection; view: ConnectionView; keys: ComposerKeys; build?: (page: BuiltPage) => void;
  row: ApiChat | null;
}) {
  const sessionId = chatIdOf(item);
  const chat = useActiveChat(owner);
  const ready = shownChat(chat, sessionId, NEW_CHAT_PAGE);
  const archivedAt = row?.archived_at ?? null;
  const gone = writable && row && chat.phase === "missing" && chat.sessionId === sessionId && !chat.otherProject;
  // a named chat's page comes from its first open, and stays through reconnects so the slot (and its draft) stays mounted
  const pages = useRef(new Map<string, string>());
  if (sessionId && ready) pages.current.set(sessionId, ready.pageId);
  const pageId = sessionId === null ? NEW_CHAT_PAGE : pages.current.get(sessionId) ?? null;
  return <div className="agent-shell">
    <ViewHeader>
      <ChatMenu id="chat-menu" item={item} close={close} writable={writable} archived={!!archivedAt} />
    </ViewHeader>
    <ChatPane owner={owner} connection={connection} view={view} keys={keys} pageId={pageId} sessionId={sessionId} build={build}
      runHeader={{ title: item.title, archivedAt, gone: !!gone, open }}
      autoFocus={sessionId === null && matchMedia("(pointer: fine)").matches}
      adopt={(chat) => replace(item, chatDestination(chat.sessionId, chat.title))} />
  </div>;
}

/** One chat's transcript, approvals, and composer. `pageId` null: the chat's page is not known yet, so no composer slot.
 * With `sessionId` null the first send creates the page's chat (a page build chat with `purpose`); `adopt` gets that chat
 * once the send settles. `build`: the chat is a page build, so it shows its receipt; the receipt opens built pages with it. */
export function ChatPane({ owner, connection, view, keys, pageId, sessionId, adopt, label, purpose, fromPane, build, empty, autoFocus, runHeader }: {
  owner: ActiveChatOwner; connection: Connection; view: ConnectionView; keys: ComposerKeys;
  pageId: string | null; sessionId: string | null; adopt: (chat: Ready) => void; label?: string;
  purpose?: "page_build"; fromPane?: true; build?: (page: BuiltPage) => void;
  /** the line an empty chat shows; `autoFocus`: the box takes focus once it takes typing */
  empty?: string; autoFocus?: boolean;
  runHeader?: { title: string; archivedAt: string | null; gone: boolean; open: OpenDestination };
}) {
  const chat = useActiveChat(owner);
  useConnection(connection); // a control change rerenders the access below
  const ready = shownChat(chat, sessionId, pageId);
  const [note, setNote] = useState<{ text: string; problem?: boolean } | null>(null);
  const commandRun = useRef(0);
  const composer = useRef<ComposerHandle>(null);
  useEffect(() => { commandRun.current++; setNote(null); }, [sessionId]);

  const slot = useComposerDelivery(owner, connection, pageId === null || runHeader?.gone ? null : { pageId, sessionId, purpose, fromPane }, ({ name, arg }, draft) => {
    const run = ++commandRun.current;
    const text = `/${name}${arg ? ` ${arg}` : ""}`;
    const show = (next: typeof note) => { if (run === commandRun.current) setNote(next); };
    show({ text: `running ${text}…` });
    void slot?.completions.run(text).then((output) => show(output ? { text: output } : null), (error: unknown) => {
      // a refused command gives its exact text back, so the reason and the draft are both there
      show({ text: error instanceof Error ? error.message : String(error), problem: true });
      if (run === commandRun.current && slot && !slot.delivery.getModel().draft) slot.delivery.edit(draft);
    });
    return true;
  });

  // the first send of a new chat settled with the chat open: the tab becomes that chat's tab and its slot takes the queue
  const sent = useRef(false);
  if (sessionId === null && slot?.model.sending) sent.current = true;
  useEffect(() => {
    if (sessionId !== null || !sent.current || slot?.model.sending || chat.phase !== "ready" || chat.pageId !== pageId) return;
    sent.current = false;
    adopt(chat);
  }, [sessionId, slot?.model.sending, chat]);

  // composerAccess decides every write: approvals and the account switch act through the slot's writer, read again at click time
  const access = slot?.access() ?? null;
  const writer = slot?.writer ?? null;
  const target = writer?.() ?? null;
  const reason = writeReason(view, chat, ready, access);
  const approvals = useMemo<Approvals>(() => ({
    hosted: Boolean(connection.fixedSessionId),
    decide: writer && target ? async (method, requestId, always) => {
      const now = writer();
      if (!now) throw new Error("this chat is not writable");
      return await createApprovalDecider(now.client, now.chat.store)(method, requestId, always);
    } : null,
    reason: view.action === "take" ? `${reason}. take control above to answer.` : access?.reason === "controlled_elsewhere" ? "answer it in the tab or app that has this chat." : reason,
  }), [connection.fixedSessionId, writer, target?.client, target?.chat.store, reason, view.action, access?.reason]);

  const shownStore = chat.phase === "ready" ? chat.store : null;
  const authId = useSyncExternalStore(shownStore?.subscribe ?? noSubscribe, () => authErrorRow(shownStore));
  const authRecovery = useMemo<AuthRecoveryTarget | null>(() => authId && ready ? {
    id: authId, sessionId: ready.sessionId, client: target?.client ?? null, reason,
    live: (asked) => { const now = writer?.(); return now?.client === asked && now.chat.sessionId === ready.sessionId; },
  } : null, [authId, ready?.sessionId, writer, target?.client, reason]);

  const store = ready?.store;
  const running = useSyncExternalStore(store?.subscribe ?? noSubscribe, () => store?.getState().turn === "running");
  const runState = useSyncExternalStore((runHeader ? store?.subscribe : undefined) ?? noSubscribe,
    () => runStateLabel(chat.phase, connection.state.phase, ready, sessionId));
  const policy = approvalHello(connection.client);
  const unavailable = ready?.approvalChanging ? "Changing tool access…"
    : sessionId && sessionId === connection.fixedSessionId ? "Change the default in Settings. This hosted chat keeps its current mode."
    : !target ? reason : !policy ? "Zeta did not report its approval policy."
    : policy.enforceApprovals ? "This server enforces approvals."
    : !ready?.approvalMode || !ready.model ? "Zeta did not report this chat’s settings."
    : running || slot?.model.sending ? "Tool access can change when the turn ends." : null;
  const changeApprovalMode = (mode: ApprovalMode) => {
    if (!ready || unavailable) return;
    const run = ++commandRun.current;
    setNote(null);
    void owner.setApprovalMode(ready.sessionId, mode).catch((error: unknown) => {
      if (run === commandRun.current) setNote({ text: error instanceof Error ? error.message : String(error), problem: true });
    });
  };

  const mode = policy?.enforceApprovals ? policy.defaultMode : ready ? ready.approvalMode : sessionId === null ? policy?.defaultMode ?? null : null;
  const reading = !ready && (chat.phase === "loading" || connection.state.phase === "connecting");
  const approval: ComposerApproval = {
    mode, label: mode === "allow" ? "YOLO" : mode === "ask" ? "Ask" : reading ? "Reading mode…" : "Mode unavailable",
    unavailable: ready || policy?.enforceApprovals ? unavailable : null,
    change: ready ? changeApprovalMode : undefined,
  };

  // a build's Try again sends its request as a new message, only while the box is empty and nothing else waits to send
  const idle = slot && access?.deliveryWritable && !slot.model.sending && !slot.model.queue.length && !slot.model.draft.trim() ? slot : null;
  const retry = idle && ready && ((request: string) => { idle.delivery.edit(request); void idle.delivery.submit(); });

  return <>
    {runHeader && <>
      <header className="run-header">
        <div className="run-header-inner">
          <h1>{runHeader.title}</h1>
          <div className="run-meta">
            <div className="run-identity"><span className="run-agent-mark" aria-hidden="true">Z</span><b>Zeta</b><span className="run-model" title={ready?.model ?? undefined}>{ready?.model ?? "Model unavailable"}</span></div>
            <RouteLink item={settings} hash="#model" open={(item, hash) => { composer.current?.rememberSelection(); runHeader.open(item, hash); }}
              className="approval-pill" data-mode={mode ?? undefined} title={approval.unavailable ?? "Open Model settings"}>{approval.label}</RouteLink>
            <span className="run-state" data-state={runState}>{runState}</span>
            <span className="run-elapsed"><span aria-hidden="true">—</span><span className="sr-only">Elapsed unavailable</span></span>
          </div>
        </div>
      </header>
      <ConnectionNotice connection={connection} view={view} />
      {sessionId && runHeader.archivedAt && <ArchivedNotice sessionId={sessionId} at={runHeader.archivedAt} />}
    </>}
    {runHeader?.gone && sessionId ? <GoneChat sessionId={sessionId} archived={!!runHeader.archivedAt} /> : <>
      {/* the session this chat or page chat shows, for the gate and the eval driver */}
      {ready && <span hidden data-session-id={ready.sessionId} />}
      <ApprovalContext.Provider value={approvals}>
        <AuthRecoveryContext.Provider value={authRecovery}>
          <ChatTranscript owner={owner} connection={connection} sessionId={sessionId} empty={empty} delivery={slot?.delivery} />
        </AuthRecoveryContext.Provider>
      </ApprovalContext.Provider>
      {build && ready && <BuildReceipt pageId={ready.pageId} sessionId={ready.sessionId} store={ready.store} retry={retry} open={build} />}
      <Composer ref={composer} slot={slot} draft={draftStore.get(sessionId ?? newChatKey(pageId ?? "", purpose))} reason={reason} locked={!access?.draftWritable} approval={approval}
        note={note} closeNote={() => { commandRun.current++; setNote(null); }} keys={keys} label={label} autoFocus={autoFocus} />
    </>}
  </>;
}
