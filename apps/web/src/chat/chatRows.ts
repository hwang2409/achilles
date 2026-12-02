import type { RowState } from "../zeta/rowState";

export type ChatRow = {
  session_id: string;
  page_id: string;
  title: string | null;
  first_title?: string | null;
  message_sent?: boolean;
  titled_by_user?: boolean;
  last_state?: RowState | null;
};

// `include` makes an unsent target eligible without changing the catalog order.
export async function findChatRow(fetcher: typeof fetch, target: { sessionId: string }, signal: AbortSignal) {
  const params = new URLSearchParams({ limit: "200", include: target.sessionId });
  for (;;) {
    const response = await fetcher(`/api/chats?${params}`, { cache: "no-store", signal });
    if (!response.ok) throw new Error(`could not load chats (${response.status})`);
    const { chats, next } = await response.json() as { chats: ChatRow[]; next: string | null };
    signal.throwIfAborted();
    const row = chats.find((chat) => chat.session_id === target.sessionId);
    if (row || !next || !chats.length) return row ?? null;
    params.set("before", next);
  }
}

/**
 * The chats a page's pane may open, best first: its newest sent chat, then the page's mapped chat. Both only when the
 * pane made them (`from_pane`): home also holds every plain chat, and those stay out of its pane.
 */
export async function paneChatRows(fetcher: typeof fetch, page: { id: string; zeta_session_id: string | null }, signal: AbortSignal) {
  const params = new URLSearchParams({ page: page.id, pane: "1", limit: "200" });
  if (page.zeta_session_id) params.set("include", page.zeta_session_id);
  const response = await fetcher(`/api/chats?${params}`, { cache: "no-store", signal });
  if (!response.ok) throw new Error(`could not load chats (${response.status})`);
  const { chats } = await response.json() as { chats: ChatRow[] };
  signal.throwIfAborted();
  const newest = chats.find((chat) => chat.message_sent);
  const mapped = chats.find((chat) => chat.session_id === page.zeta_session_id);
  return [...new Set([newest, mapped])].filter((row): row is ChatRow => row !== undefined);
}
