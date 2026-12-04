import type { ZetaClient } from "@fulcrum/zeta";
import { cutTitle, type ActiveChatOwner, type ActiveChatSnapshot } from "../chat/activeChatOwner";
import { shellFetch } from "../shell";
import { approvalHello, supportsFeature, supportsRequest, type Connection, type ConnectionState } from "../zeta/connection";
import { deliverChatMessage, steerDropReason, TurnEndedUnreadError } from "../zeta/message";
import { patchChat } from "../zeta/rowState";
import { createChatCreationOwner, newChatKey } from "./chatCreation";
import { chatQueues } from "./chatQueues";
import type { DeliveryOptions } from "./composerDelivery";
import { draftStore } from "./draftStore";
import { IMAGE_FEATURE, IMAGE_REQUEST } from "./images";
import { completionSource } from "./completionSource";
import { bind, unadopted } from "../pages/buildOwner";
import { setCreateMode } from "../pages/createMode";

/** `purpose: "page_build"`: the first send creates a page build chat (create mode on, never the page's mapped chat).
 * `fromPane`: the composer is the page's own chat pane, so the chat its first send creates is the page's. */
export type ComposerTarget = { pageId: string; sessionId: string | null; purpose?: "page_build"; fromPane?: true };
type Ready = Extract<ActiveChatSnapshot, { phase: "ready" }>;

/** `draftWritable`: the draft and its images; `deliveryWritable`: send, retry, edit or cancel a queued row, stop.
 * `reason` names why delivery is not writable: the last known access, `unknown` access, the `connection`, or the `chat` (it refuses writes now). */
export type ComposerAccess = {
  draftWritable: boolean; deliveryWritable: boolean;
  reason: "observer" | "controlled_elsewhere" | "unknown" | "connection" | "chat" | null;
};

/** The one writability rule for a composer. The draft is this tab's while it is the chat's last known controller, also while
 * the connection is down (the draft goes out after the reconnect); another tab's or app's draft, or an unknown one, is read-only.
 * A new chat's draft is this tab's on a controller connection, also while the chat opens (its first send waits for the open).
 * Delivery needs a live controller connection and a chat that takes writes now. */
export function composerAccess(state: ConnectionState, chat: ActiveChatSnapshot, { pageId, sessionId }: ComposerTarget): ComposerAccess {
  const connected = state.phase === "connected";
  const kept = chat.phase === "ready" ? chat : "previous" in chat ? chat.previous : null;
  const shown = kept?.pageId === pageId && kept.sessionId === sessionId ? kept : null;
  const fresh = sessionId === null && chat.phase === "empty" && chat.pageId === pageId;
  const opening = sessionId === null && chat.phase === "loading";
  // a live observer connection or a refused takeover means another tab or app controls zeta, whatever the chat last said
  const observing = (connected && state.authority !== "controller") || state.phase === "controller_taken";
  const access = observing ? "observer" : shown?.access ?? ((fresh || opening) && connected ? "controller" : undefined);
  if (access !== "controller") return { draftWritable: false, deliveryWritable: false, reason: access ?? "unknown" };
  if (!connected) return { draftWritable: true, deliveryWritable: false, reason: "connection" };
  const takesWrites = fresh || (shown === chat && chat.canWrite);
  return { draftWritable: true, deliveryWritable: takesWrites, reason: takesWrites ? null : "chat" };
}
let liveCreation: ReturnType<typeof createChatCreationOwner> | undefined;

type Pane = { writable(): boolean; add(note: string): void };
const panes = new Map<string, Pane>();
const paneListeners = new Set<() => void>();
const noteListeners = new Set<(pageId: string) => void>();
/** The mounted page chat panes, by page: Health puts a note into a pane's draft here, through that pane's slot. */
export const paneDraft = {
  subscribe(listener: () => void) { paneListeners.add(listener); return () => { paneListeners.delete(listener); }; },
  /** true while the page's pane is mounted and this tab may write its draft (not an observer) */
  writable: (pageId: string) => panes.get(pageId)?.writable() ?? false,
  /** adds `note` to the pane's draft on its own line (never sends), then tells `onNote` listeners so the pane shows and takes focus */
  add(pageId: string, note: string) {
    const pane = panes.get(pageId);
    if (!pane?.writable()) return false;
    pane.add(note);
    for (const listener of noteListeners) listener(pageId);
    return true;
  },
  onNote(listener: (pageId: string) => void) { noteListeners.add(listener); return () => { noteListeners.delete(listener); }; },
};
const panesChanged = () => { for (const listener of paneListeners) listener(); };

/** Mounts one slot for the selected chat. The empty slot owns its first send through settlement,
 * even while activeChat attaches the newly created chat. Dispose the slot on user navigation. */
export function mountComposer(
  activeChat: Pick<ActiveChatOwner, "getSnapshot" | "subscribe" | "select">,
  { pageId, sessionId, purpose, fromPane }: ComposerTarget,
  { connection, request = fetch, creation = liveCreation ??= createChatCreationOwner(), onCommand = () => false }: {
    connection: Connection; request?: typeof fetch; creation?: ReturnType<typeof createChatCreationOwner>; onCommand?: DeliveryOptions["onCommand"];
  },
) {
  const newKey = newChatKey(pageId, purpose);
  const key = sessionId ?? newKey;
  const lifetime = new AbortController();
  let createdId: string | undefined;
  const current = () => !lifetime.signal.aborted;
  const controller = () => connection.state.phase === "connected" && connection.state.authority === "controller" ? connection.client : null;
  const ready = () => {
    const chat = activeChat.getSnapshot();
    return chat.phase === "ready" && chat.pageId === pageId && chat.sessionId === (sessionId ?? createdId) ? chat : undefined;
  };
  const empty = () => {
    const chat = activeChat.getSnapshot();
    return !sessionId && chat.phase === "empty" && chat.pageId === pageId;
  };
  const running = () => ready()?.store.getState().turn === "running";
  const access = () => composerAccess(connection.state, activeChat.getSnapshot(), { pageId, sessionId: sessionId ?? createdId ?? null });
  const state = (): DeliveryOptions["state"] => {
    if (!current()) return "read-only";
    const now = access();
    if (now.deliveryWritable) return running() ? "steerable" : "idle";
    // only a new chat waits, on this tab's controller connection: while it opens, and after its open failed (its rows can be
    // cancelled, and they go out if a retry opens it)
    const phase = activeChat.getSnapshot().phase;
    return !sessionId && !createdId && controller() && (phase === "loading" || phase === "error") ? "waiting" : "read-only";
  };
  /** This tab's write target, read when an action runs: the controlling client and the attached chat, only while `access` allows delivery. */
  const writer = () => {
    const chat = ready(); const client = controller();
    return current() && access().deliveryWritable && client && chat ? { client, chat } : undefined;
  };

  /** Selects `id` on this page and resolves once the active chat shows it. */
  const attachTo = (client: ZetaClient, id: string) => new Promise<Ready>((resolve, reject) => {
    const signal = lifetime.signal;
    const done = (failure?: string, chat?: Ready) => {
      unsubChat(); unsubConnection(); signal.removeEventListener("abort", check);
      if (chat) resolve(chat); else reject(new Error(failure));
    };
    const check = () => {
      if (signal.aborted || controller() !== client) return done("the chat changed while attaching");
      const chat = activeChat.getSnapshot();
      if (chat.phase === "loading") return;
      if (chat.phase === "ready" && chat.sessionId === id && chat.pageId === pageId) return done(undefined, chat);
      done(chat.phase === "error" ? chat.error : "could not attach the new chat");
    };
    const unsubChat = activeChat.subscribe(check);
    const unsubConnection = connection.subscribe(check);
    signal.addEventListener("abort", check, { once: true });
    activeChat.select({ pageKey: pageId, sessionId: id });
    check();
  });

  async function createFirst(client: ZetaClient): Promise<Ready> {
    // a reload before this tab took the build's chat: the build resumes there, it never makes a second chat (and page)
    const resumed = purpose && unadopted();
    if (resumed) {
      createdId = resumed;
      return await attachTo(client, resumed);
    }
    const policy = approvalHello(client);
    if (!policy) throw new Error("zeta did not report the tool access default for new chats");
    const signal = lifetime.signal;
    const url = `/api/pages/${encodeURIComponent(pageId)}`;
    const read = async <T,>(path: string): Promise<T> => {
      const response = await shellFetch(path, { cache: "no-store", signal }, request);
      if (!response.ok) throw new Error(`could not open the page (${response.status})`);
      return await response.json() as T;
    };
    const page = await read<{ workspace: string; zeta_session_id: string | null; create_mode?: boolean }>(url);
    const { credential } = await read<{ credential: string }>(`${url}/credential`);
    if (!empty() || !current() || controller() !== client) throw new Error("the chat changed before it could be created");
    // a build needs create_page: create mode goes on before zeta makes the session, so its first tool list has it.
    // it stays on: create mode is the page's setting, which the user turns off (palette, Ctrl/Cmd+., or the build receipt)
    if (purpose && page.create_mode !== true) {
      await setCreateMode(pageId, true, request);
      if (!empty() || !current() || controller() !== client) throw new Error("the chat changed before it could be created");
    }
    const attached = await creation.ensure({
      input: { client, pageId, credential, cwd: page.workspace, mode: policy.defaultMode, purpose, ...(fromPane && { fromPane }),
        // An empty selection can mean the mapped session is controlled elsewhere. Never replace that mapping. A build chat maps nothing.
        ...(page.zeta_session_id === null && !purpose ? { mapExpectedSessionId: null } : {}), },
      current,
      connected: () => controller() === client,
      attach: (id) => {
        const pending = creation.status(pageId, purpose).pending;
        if (pending?.sessionId === id) {
          createdId = id;
          // before the creation owner forgets its pending record, so a reload always finds this build's chat
          if (purpose) bind(id);
        }
        return attachTo(client, id);
      },
    })!;
    if (attached.sessionId !== createdId) throw new Error("another tab opened this page before the message was sent");
    return attached;
  }

  const options = (): DeliveryOptions => ({
    state: state(), lockDraft: !access().draftWritable, onCommand, defaultValue: draftStore.get(key), isTurnRunning: running,
    onDraftChange: (text) => draftStore.set(key, text),
    onDraftSubmit: (text) => draftStore.confirm(key, text),
    async onSubmit(text, intent, track) {
      const client = controller();
      if (!current() || !access().deliveryWritable || !client) throw new Error("zeta is not writable");
      if (intent.images && !(supportsFeature(client, IMAGE_FEATURE) && supportsRequest(client, IMAGE_REQUEST))) throw new Error("this zeta does not accept images");
      const existing = ready();
      if (!existing && !empty()) throw new Error("this chat is not attached");
      const target = existing ?? await createFirst(client);
      if (!current() || controller() !== client || !access().deliveryWritable) throw new Error("this chat is not writable");
      const id = intent.deliveryId ?? crypto.randomUUID();
      let used;
      try {
        used = await deliverChatMessage(client, target.sessionId, text, id, Boolean(existing && intent.steer), track, (deliveryId) => steerDropReason(target.store, deliveryId), undefined, intent.images);
      } catch (error) {
        if (error instanceof TurnEndedUnreadError) target.store.dispatch({ type: "delivery_status", delivery_id: id, method: "steer", status: "dropped", content: "", reason: "turn_end" });
        throw error;
      }
      if (used === "stopped") return;
      const first = cutTitle(text.trim() ? text : intent.images?.map((image) => image.name).join(", ") ?? "");
      void patchChat(target.sessionId, { message: true, ...(!target.sent ? { first_message: first } : {}) }, request).catch(() => {});
    },
    async onStop() {
      const target = writer();
      if (!target) throw new Error("this chat is not writable");
      await target.client.request("abort", { session_id: target.chat.sessionId });
    },
  });
  const delivery = chatQueues.open(key, options(), sessionId ? newKey : undefined);
  let store: Ready["store"] | undefined;
  let unsubscribeStore: (() => void) | undefined;
  const reconcile = () => {
    if (!store) return;
    const model = delivery.getModel();
    const held = new Set(model.queue.filter((row) => row.id !== model.send?.id).flatMap((row) => row.held ? [row.held] : []));
    const sending = model.send && !model.send.steer && model.send.echoed === false ? model.send.deliveryId : undefined;
    if (!held.size && !sending) return;
    let newest = true;
    for (const { id } of [...store.getState().outline].reverse()) {
      const item = store.getItem(id);
      if (item?.type !== "user") continue;
      if (item.event.type === "user_message" && item.event.delivery_id) {
        const id = item.event.delivery_id;
        if (held.has(id) || (newest && id === sending && item.event.mode === "send")) delivery.echo(id);
      }
      newest = false;
    }
  };
  const refresh = () => {
    if (!current()) return;
    const nextStore = ready()?.store;
    if (nextStore !== store) {
      unsubscribeStore?.(); store = nextStore;
      unsubscribeStore = store?.subscribe(refresh);
    }
    reconcile();
    const next = options();
    delivery.update(next);
    if (next.state !== delivery.getModel().state || next.defaultValue !== delivery.getModel().draft) delivery.sync(next.state, next.defaultValue);
    if (fromPane) panesChanged();
  };
  // Reconcile at track time too: history may already contain a held delivery when a queue is reopened.
  const subscriptions = [activeChat.subscribe(refresh), connection.subscribe(refresh), delivery.subscribe(reconcile), draftStore.subscribeRemote(key, refresh)];
  const pane: Pane = {
    writable: () => current() && access().draftWritable,
    add(note) {
      const draft = delivery.getModel().draft.trimEnd();
      delivery.edit(draft ? `${draft}\n${note}` : note);
    },
  };
  if (fromPane) panes.set(pageId, pane);
  refresh();
  const detach = delivery.attach();
  return {
    delivery,
    access,
    writer,
    completions: completionSource(() => {
      const target = writer();
      return target && { client: target.client, sessionId: target.chat.sessionId };
    }),
    dispose() {
      if (!current()) return;
      lifetime.abort(); detach(); unsubscribeStore?.();
      for (const unsubscribe of subscriptions) unsubscribe();
      if (panes.get(pageId) === pane) { panes.delete(pageId); panesChanged(); }
      chatQueues.settle();
    },
  };
}
