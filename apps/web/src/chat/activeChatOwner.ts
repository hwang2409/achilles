import type { SessionLease, ZetaClient } from "@fulcrum/zeta";
import { shellFetch } from "../shell";
import { approvalHello, isApprovalMode, supportsFeature, supportsRequest, type ApprovalMode, type Connection } from "../zeta/connection";
import { holdAttached, reclaimHeld, refreshParked } from "../zeta/parked";
import { patchChat, writeRowState, type RowState } from "../zeta/rowState";
import { applyApprovalMode, applyParticipantApprovalMode, ChatBusyError, CONTROLLED_RETRIES, loadSession, openHomeSession, pageBinding, ParkedLimitError, readSessionSettings, SessionControlledError, SessionNotFoundError, TooManyChatsError } from "../zeta/session";
import { createTurnEndOwner, onSessionSettingsChanged, whenTurnEnds } from "../zeta/turnEnd";
import { findChatRow, paneChatRows, type ChatRow } from "./chatRows";

type Page = { id: string; zeta_session_id: string | null; workspace: string };
// a chat tab names only its session: the owner finds its page. `fresh`: a new chat, so attach none of the page's chats.
type Target = { pageKey: string; sessionId?: string | null; fresh?: true } | { pageKey?: undefined; sessionId: string; fresh?: undefined };
// a session names one chat whatever page key came with it, so a tab that names the chat a new-chat send created keeps it attached
const sameTarget = (a: Target | null, b: Target | null) =>
  a?.sessionId || b?.sessionId ? a?.sessionId === b?.sessionId : a?.pageKey === b?.pageKey && a?.fresh === b?.fresh;
type Ready = {
  phase: "ready"; pageId: string; sessionId: string; store: SessionLease["store"];
  access: "controller" | "observer" | "controlled_elsewhere";
  canWrite: boolean; rebind: boolean; approvalChanging?: boolean;
  approvalMode: ApprovalMode | null; model: string | null; cwd: string | null;
  title: string; autoTitle: string; sent: boolean;
};
export type ActiveChatSnapshot =
  | { phase: "idle" }
  | { phase: "offline"; previous: Ready | null }
  | { phase: "loading"; slow: boolean; previous: Ready | null }
  | { phase: "empty"; pageId: string }
  | { phase: "missing"; pageId?: string; sessionId: string; otherProject?: true }
  | { phase: "error"; error: string; sessionId?: string }
  | { phase: "busy"; reason: "turn" | "parked_limit" | "resident_limit"; sessionId: string | null; parked?: string[]; previous: Ready | null }
  | Ready;

type Options = {
  fetcher?: typeof fetch;
  clock?: Pick<typeof globalThis, "setTimeout" | "clearTimeout">;
};
const ATTACH_SLOW_MS = 15_000;

// Cut by code points so the server's 200-character limit never splits an emoji.
export const cutTitle = (text: string) => Array.from(text.trim()).slice(0, 200).join("");
function firstUserText(store: SessionLease["store"]) {
  for (const { id } of store.getState().outline) {
    const item = store.getItem(id);
    if (item?.type === "user" && item.event.type === "user_message" && item.event.text.trim()) return item.event.text;
  }
  return "";
}

async function openFixedInteraction(socket: ZetaClient, id: string, signal: AbortSignal) {
  if (!["multi_controller", "session_replay_seq", "shared_session_interaction"].every((feature) => supportsFeature(socket, feature)) ||
      !supportsRequest(socket, "session_interaction_join")) {
    throw new Error("this zeta cannot open the hosted chat for interaction.");
  }
  const lease = await socket.openSessionReplay(id, { interaction: true, signal });
  if (lease.state.replay.phase === "joined") return lease;
  lease.release();
  throw new Error("this zeta did not grant interaction for the hosted chat.");
}

type SessionSettings = { name: string | null; rebind: boolean; cwd: string | null } & Awaited<ReturnType<typeof readSessionSettings>>;
const rowSettings = (row: ChatRow | null): SessionSettings => ({
  name: row?.title ?? row?.first_title ?? null, rebind: false, cwd: null, approvalMode: null, model: null,
});

/** One per tab/connection. The caller selects (or clears) a target and disposes the owner, not the shared connection. */
export function createActiveChatOwner(connection: Connection, { fetcher = fetch, clock = globalThis }: Options = {}) {
  let snapshot: ActiveChatSnapshot = { phase: "idle" };
  const listeners = new Set<() => void>();
  let wanted: Target | null = null;
  let pinned: string | null = null;
  let client: ZetaClient | null = null;
  let attempt: AbortController | null = null;
  let socketLifetime = new AbortController();
  let cancelTurnWork: (() => void) | null = null;
  type Retained = { lease: SessionLease; ready: Ready; lastState?: RowState | null; stopSettings?: () => void };
  let retained: Retained | null = null;
  // the last chat of a lost socket: still readable while offline and while it reopens.
  let stale: Ready | null = null;
  let disposed = false;
  // A late resume on the same socket must finish before a newer attachment can change the attached session.
  const attaching = new WeakMap<ZetaClient, { key: string; barrier?: Promise<void>; tail: Promise<void> }>();
  const publish = (next: ActiveChatSnapshot) => {
    snapshot = next;
    for (const listener of [...listeners]) listener();
  };
  const release = () => { retained?.stopSettings?.(); retained?.lease.release(); retained = null; };
  const previous = () => { const ready = retained?.ready ?? stale; return ready ? { ...ready, canWrite: false, approvalChanging: false } : null; };
  const lose = () => { stale = retained?.ready ?? stale; release(); };
  const cancel = () => {
    retained?.stopSettings?.();
    attempt?.abort(); attempt = null;
    cancelTurnWork?.(); cancelTurnWork = null;
  };

  async function readPage(key: string, signal: AbortSignal) {
    const response = await fetcher(`/api/pages/${encodeURIComponent(key)}`, { cache: "no-store", signal });
    if (!response.ok) throw new Error("page not found");
    return await response.json() as Page;
  }
  async function credentialOf(page: Page, signal: AbortSignal) {
    const response = await shellFetch(`/api/pages/${encodeURIComponent(page.id)}/credential`, { cache: "no-store", signal }, fetcher);
    if (!response.ok) throw new Error(`could not load page credential (${response.status})`);
    return ((await response.json()) as { credential: string }).credential;
  }

  async function open(socket: ZetaClient, target: Target, writer: boolean, retries: number, signal: AbortSignal) {
    let sessionId = target.sessionId ?? undefined;
    const fixedId = sessionId === connection.fixedSessionId ? sessionId : undefined;
    const pending: { lease?: SessionLease } = {};
    const current = () => !signal.aborted;
    const liveSocket = socketLifetime.signal;
    const finish = (next: ActiveChatSnapshot) => { release(); publish(next); };
    const slow = clock.setTimeout(() => { if (current()) publish({ phase: "loading", slow: true, previous: previous() }); }, ATTACH_SLOW_MS);
    signal.addEventListener("abort", () => clock.clearTimeout(slow), { once: true });
    let known: ChatRow | null = null;
    const openLease = async (page: Page, id: string, acquire: () => Promise<SessionLease>) => {
      release();
      try { pending.lease = await acquire(); }
      catch (error) {
        signal.throwIfAborted();
        const code = (error as { data?: { code?: string } } | null)?.data?.code;
        if (code !== "session_not_found" && code !== "session_out_of_scope") throw error;
        if (target.sessionId) finish({ phase: "missing", pageId: page.id, sessionId: id, ...(code === "session_out_of_scope" && { otherProject: true }) });
        return null;
      }
      return pending.lease;
    };
    const retain = (page: Page, id: string, lease: SessionLease, row: ChatRow | null, access: Ready["access"], session: SessionSettings) => {
      const userTitled = Boolean(row?.titled_by_user);
      const historyTitle = row && !userTitled && !(row.message_sent && (row.title || row.first_title)) ? cutTitle(firstUserText(lease.store)) : "";
      const autoTitle = session.name?.trim() || (userTitled ? "" : row?.title?.trim()) || row?.first_title?.trim() || historyTitle || "new chat";
      const title = userTitled ? row?.title?.trim() || autoTitle : autoTitle;
      const controlled = access === "controller";
      const ready: Ready = {
        phase: "ready", pageId: page.id, sessionId: id, store: lease.store, access, title, autoTitle,
        sent: row?.message_sent ?? false, cwd: session.cwd, model: session.model,
        rebind: session.rebind, approvalMode: session.approvalMode,
        canWrite: controlled && !session.rebind,
      };
      const opened: Retained = retained = { lease, ready, lastState: row?.last_state };
      stale = null;
      delete pending.lease;
      pinned = id;
      return { opened, userTitled, historyTitle };
    };
    const attach = async (page: Page) => {
      signal.throwIfAborted();
      const selected = target.sessionId ? known ?? await findChatRow(fetcher, { sessionId: target.sessionId }, signal) : null;
      if (target.sessionId && selected?.page_id !== page.id) {
        finish({ phase: "missing", pageId: page.id, sessionId: target.sessionId });
        return;
      }
      const observedSettings = (id: string) => readSessionSettings(socket, id).catch(() => ({ approvalMode: null, model: null }));
      if (fixedId) {
        signal.throwIfAborted();
        const id = fixedId;
        const lease = await openLease(page, id, () => openFixedInteraction(socket, id, signal));
        if (!lease) return;
        signal.throwIfAborted();
        const settings = await observedSettings(id);
        signal.throwIfAborted();
        const { opened } = retain(page, id, lease, selected, "controller", { ...rowSettings(selected), ...settings });
        opened.stopSettings = onSessionSettingsChanged(socket, (eventId, confirmed) => {
          if (!current() || connection.client !== socket || retained !== opened || snapshot !== opened.ready || eventId !== id) return;
          opened.ready = { ...opened.ready, ...confirmed };
          publish(opened.ready);
        });
        publish(opened.ready);
        return;
      }
      const pane = target.sessionId || target.fresh ? [] : await paneChatRows(fetcher, page, signal);
      const ids = target.sessionId ? [target.sessionId] : pane.map((row) => row.session_id);
      const auth = writer && ids.some(Boolean) ? await credentialOf(page, signal) : null;
      if (writer) {
        signal.throwIfAborted();
        await reclaimHeld(socket, target.sessionId ?? null, async (id) => {
          const row = await findChatRow(fetcher, { sessionId: id }, liveSocket);
          if (!row) return null;
          const heldPage = await readPage(row.page_id, liveSocket);
          const credential = await credentialOf(heldPage, liveSocket);
          return liveSocket.aborted ? null : pageBinding(credential, heldPage.workspace);
        });
      }
      for (const id of ids) {
        if (!id) continue;
        sessionId = id;
        signal.throwIfAborted();
        const row = selected ?? pane.find((chat) => chat.session_id === id) ?? null;
        signal.throwIfAborted();
        let access: Ready["access"] = writer ? "controller" : "observer";
        let session = rowSettings(row);
        if (auth !== null) {
          try { session = await openHomeSession(socket, id, auth, page.workspace, current, target.sessionId ? retries : 0); }
          catch (error) {
            if (error instanceof SessionNotFoundError) {
              if (!target.sessionId) continue;
              finish({ phase: "missing", pageId: page.id, sessionId: id, ...(error.otherProject && { otherProject: true }) });
              return;
            }
            if (!(error instanceof SessionControlledError)) throw error;
            if (!target.sessionId) break;
            access = "controlled_elsewhere";
          }
        }
        signal.throwIfAborted();
        // Resume (when allowed) must precede Fulcrum's history-and-subscribe join.
        const lease = await openLease(page, id, () => loadSession(socket, id, current));
        if (!lease) {
          if (target.sessionId) return;
          continue;
        }
        signal.throwIfAborted();
        if (access !== "controller") {
          session = { ...session, ...await observedSettings(id) };
          signal.throwIfAborted();
        }
        const { opened, userTitled, historyTitle } = retain(page, id, lease, row, access, session);
        const { ready } = opened;
        if (access === "controller") {
          if (historyTitle) void patchChat(id, { first_message: historyTitle }, fetcher).catch(() => {});
          if (!userTitled && session.name?.trim() && session.name.trim() !== row?.title?.trim()) void patchChat(id, { title: ready.title }, fetcher).catch(() => {});
          holdAttached(id);
          void refreshParked(socket).catch(() => {});
          if (auth !== null && ready.rebind) {
            const work = createTurnEndOwner({
              client: socket, sessionId: id, binding: pageBinding(auth, page.workspace), clock,
              settled() {
                if (!current()) return;
                opened.ready = { ...opened.ready, rebind: false, canWrite: true };
                publish(opened.ready);
              },
              failed(error) { if (current()) { cancel(); finish({ phase: "error", error: attachmentError(error, true), sessionId: id }); } },
            });
            cancelTurnWork = work.dispose;
          }
        }
        publish(ready);
        return;
      }
      finish({ phase: "empty", pageId: page.id });
    };
    try {
      // a tab names only its session, so its page comes from the session's row
      known = target.pageKey === undefined ? await findChatRow(fetcher, { sessionId: target.sessionId }, signal) : null;
      signal.throwIfAborted();
      const pageKey = target.pageKey ?? known?.page_id;
      if (!pageKey) { finish({ phase: "missing", sessionId: target.sessionId! }); return; }
      const page = await readPage(pageKey, signal);
      signal.throwIfAborted();
      if (fixedId && !writer) throw new Error("this zeta cannot open the hosted chat for interaction.");
      if (writer && !fixedId && !supportsFeature(socket, "session_mcp_bindings")) throw new Error("this zeta does not support page tools");
      const prior = attaching.get(socket);
      // Retrying the same named chat does not swap sessions, so it can bypass its slow answer.
      const key = JSON.stringify([pageKey, target.sessionId]);
      const barrier = target.sessionId && prior?.key === key ? prior.barrier : prior?.tail;
      const run = barrier ? barrier.then(() => attach(page)) : attach(page);
      const drained = run.catch(() => {});
      const tail = prior ? Promise.all([prior.tail, drained]).then(() => {}) : drained;
      const queue = { key, barrier, tail };
      attaching.set(socket, queue);
      void tail.then(() => { if (attaching.get(socket) === queue) attaching.delete(socket); });
      await run;
    } catch (error) {
      if (!current()) return;
      if (error instanceof ChatBusyError || error instanceof ParkedLimitError || error instanceof TooManyChatsError) {
        const running = error instanceof ChatBusyError ? error.sessionId : null;
        if (running && running !== retained?.ready.sessionId) {
          cancelTurnWork = whenTurnEnds(socket, running, () => { if (current()) start(0); });
        }
        publish({ phase: "busy", sessionId: running, previous: previous(), reason: error instanceof ChatBusyError ? "turn" : error instanceof ParkedLimitError ? "parked_limit" : "resident_limit", ...(error instanceof ParkedLimitError ? { parked: error.parked } : {}) });
      } else finish({ phase: "error", error: attachmentError(error, writer), sessionId });
    } finally {
      clock.clearTimeout(slow);
      pending.lease?.release();
    }
  }

  function start(retries: number) {
    cancel();
    if (!wanted) { release(); publish({ phase: "idle" }); return; }
    if (!client || connection.state.phase !== "connected") { lose(); publish({ phase: "offline", previous: previous() }); return; }
    const signal = (attempt = new AbortController()).signal;
    const socket = client;
    const writer = connection.state.authority === "controller";
    const target = { ...wanted, sessionId: wanted.sessionId ?? pinned } as Target;
    publish({ phase: "loading", slow: false, previous: previous() });
    if (!signal.aborted) void open(socket, target, writer, retries, signal);
  }
  client = connection.client;
  const unsubscribe = connection.subscribe(() => {
    if (disposed || client === connection.client) return;
    socketLifetime.abort();
    socketLifetime = new AbortController();
    client = connection.client;
    lose();
    if (wanted) start(CONTROLLED_RETRIES);
  });
  const controls = (socket: ZetaClient) => connection.client === socket && connection.state.phase === "connected" && connection.state.authority === "controller";
  return {
    async setApprovalMode(sessionId: string, mode: ApprovalMode) {
      const chat = retained;
      const socket = client;
      const policy = approvalHello(socket);
      if (!isApprovalMode(mode) || !chat || !socket || !controls(socket) || snapshot !== chat.ready ||
          chat.ready.sessionId !== sessionId || !chat.ready.canWrite || chat.ready.access !== "controller" ||
          !chat.ready.approvalMode || !chat.ready.model || !policy || policy.enforceApprovals || chat.ready.approvalChanging) {
        throw new Error("tool access cannot change for this chat right now");
      }
      const running = () => chat.ready.store.getState().turn === "running";
      const busy = "tool access can change when the turn ends";
      if (running()) throw new Error(busy);
      const current = () => retained === chat && snapshot === chat.ready && controls(socket);
      const show = (update: Partial<Ready>) => { chat.ready = { ...chat.ready, ...update }; publish(chat.ready); };
      show({ approvalChanging: true });
      try {
        const apply = sessionId === connection.fixedSessionId ? applyParticipantApprovalMode : applyApprovalMode;
        const result = await apply(socket, sessionId, mode, () => current() && !running());
        if (!current()) return;
        if (!result.approvalMode) throw new Error("zeta did not confirm this chat’s tool access");
        show({ approvalMode: result.approvalMode, model: result.model });
        if (result.pending) throw new Error(busy);
        if (result.approvalMode !== mode) throw new Error("zeta did not change this chat’s tool access");
      } finally {
        if (current()) show({ approvalChanging: false });
      }
    },
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    select(target: Target | null) {
      if (disposed || sameTarget(wanted, target)) return;
      const initial = !wanted;
      wanted = target && { ...target };
      pinned = null;
      stale = null;
      if (connection.fixedSessionId) connection.selectInteraction(target?.sessionId === connection.fixedSessionId);
      start(initial ? CONTROLLED_RETRIES : 0);
    },
    retry() { if (!disposed && wanted) start(0); },
    recordLastState(sessionId: string, state: RowState) {
      if (snapshot.phase !== "ready" || snapshot.access !== "controller" || snapshot.sessionId !== sessionId || !retained) return;
      if (retained.lastState === state) return;
      retained.lastState = undefined;
      void writeRowState(sessionId, state, {}, fetcher);
    },
    dispose() {
      if (disposed) return;
      disposed = true; unsubscribe(); socketLifetime.abort(); cancel(); release(); listeners.clear(); snapshot = { phase: "idle" };
      if (connection.fixedSessionId && wanted?.sessionId === connection.fixedSessionId) connection.selectInteraction(false);
    },
  };
}

function attachmentError(error: unknown, writer: boolean) {
  const message = error instanceof Error ? error.message : String(error);
  if (message === "Failed to fetch" || message === "Load failed") return "achilles is unavailable while loading the chat.";
  if (!writer && message.includes("server has no active session")) return "this chat is not open in any tab. take control to open it here.";
  return message.includes("MCP server is not a trusted global server: achilles")
    ? "achilles is not trusted by zeta. add it to $ZETA_HOME/mcp.json, then restart zeta serve." : message;
}

export type ActiveChatOwner = ReturnType<typeof createActiveChatOwner>;
