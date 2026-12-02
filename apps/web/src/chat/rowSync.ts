import { useEffect, useRef, useSyncExternalStore } from "react";
import type { Connection } from "../zeta/connection";
import { pendingApprovals } from "../zeta/approvals";
import { keepRowWrites, subscribeRowWrites, verifyChatStates, type RowState } from "../zeta/rowState";
import type { ActiveChatOwner, ActiveChatSnapshot } from "./activeChatOwner";
import { authErrorRow } from "./AuthRecovery";
import type { ApiChat, ChatCatalogOwner } from "./chatCatalogOwner";

type Store = Extract<ActiveChatSnapshot, { phase: "ready" }>["store"];
const noSubscribe = () => () => {};

/** The shown chat's state as its row stores it: waiting on an approval, failed, running, or idle. */
function liveState(store: Store): RowState {
  if (pendingApprovals(store).length) return "approval";
  const state = store.getState();
  if (state.endOutcome === "failed" || authErrorRow(store)) return "failed";
  return state.turn === "running" ? "running" : "idle";
}

/**
 * Keeps the chat rows (the sidebar, home, the status bar, and notifications read only these) true to the chats: the
 * shown chat stores its live state, every chat write here or in another tab of this browser loads the list again, a
 * return to this tab loads it again (other browsers), and each list load checks rows no tab holds with zeta.
 * Returns the shown chat and its live state.
 */
export function useChatRowSync({ catalog, chat, snapshot, chats, connection, reloadPages }: {
  catalog: ChatCatalogOwner; chat: ActiveChatOwner; snapshot: ActiveChatSnapshot; chats: readonly ApiChat[];
  connection: Connection; reloadPages: () => void;
}) {
  const ready = snapshot.phase === "ready" ? snapshot : null;
  const store = ready?.store ?? null;
  const state = useSyncExternalStore(store?.subscribe ?? noSubscribe, () => store ? liveState(store) : null);
  useEffect(() => { if (ready && state) chat.recordLastState(ready.sessionId, state); }, [chat, ready?.sessionId, state]);

  const own = ready?.access === "controller" ? ready.sessionId : null;
  useEffect(() => keepRowWrites(new Set(own ? [own] : [])), [own]);

  // a list another tab's write loaded is not checked: that tab holds the chat and just stored its state
  const remote = useRef(false);
  useEffect(() => subscribeRowWrites((fromOtherTab) => { remote.current = fromOtherTab; catalog.reload(); }), [catalog]);
  useEffect(() => {
    // this load is ours, so its rows are checked even if another tab's reload left the skip flag set (that reload failed)
    const back = () => { if (document.visibilityState === "visible") { remote.current = false; catalog.reload(); reloadPages(); } };
    addEventListener("focus", back);
    document.addEventListener("visibilitychange", back);
    return () => { removeEventListener("focus", back); document.removeEventListener("visibilitychange", back); };
  }, [catalog, reloadPages]);
  const controller = useSyncExternalStore(connection.subscribe, () => connection.state.phase === "connected" && connection.state.authority === "controller");
  useEffect(() => {
    if (remote.current) { remote.current = false; return; }
    const client = connection.client;
    if (!client || !controller || !chats.length) return;
    void verifyChatStates(client, chats, new Set(ready ? [ready.sessionId] : []));
  }, [connection, controller, chats]);
  return ready && state ? { sessionId: ready.sessionId, state } : null;
}
