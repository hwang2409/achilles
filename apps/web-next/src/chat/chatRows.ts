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
export async function findChatRow(fetcher: typeof fetch, target: { sessionId: string } | { pageId: string }, signal: AbortSignal) {
  const params = new URLSearchParams({ limit: "200" });
  if ("sessionId" in target) params.set("include", target.sessionId);
  for (;;) {
    const response = await fetcher(`/api/chats?${params}`, { cache: "no-store", signal });
    if (!response.ok) throw new Error(`could not load chats (${response.status})`);
    const { chats, next } = await response.json() as { chats: ChatRow[]; next: string | null };
    signal.throwIfAborted();
    const row = chats.find((chat) => "sessionId" in target ? chat.session_id === target.sessionId : chat.page_id === target.pageId);
    if (row || !next || !chats.length) return row ?? null;
    params.set("before", next);
  }
}
