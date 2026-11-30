import { useEffect, useRef, useState } from "react";
import { createListOwner, initialListState, type ListOwner } from "../pageList";
import type { Chat } from "../surface/AgentNavAdapter";
import { subscribeRowWrites } from "../zeta/rowState";

// the page whose chat made this page, when it was made from another page
export type MadeFrom = { route: string; title: string } | null;
const initial = initialListState<Chat, MadeFrom>(null);

/** One page's chats, newest first, 20 at a time; `openId` lists the open chat even before its first message. */
export function usePageChats(pageId: string, openId: string | null) {
  const [list, setList] = useState(initial);
  const owner = useRef<ListOwner<string, Chat, MadeFrom> | null>(null);
  const open = useRef(openId);
  open.current = openId;
  if (!owner.current) {
    owner.current = createListOwner(initial, async (page, before, signal, limit = 20) => {
      const params = new URLSearchParams({ page, limit: String(limit) });
      if (open.current) params.set("include", open.current);
      if (before) params.set("before", before);
      const response = await fetch(`/api/chats?${params}`, { cache: "no-store", signal });
      if (!response.ok) throw new Error(`could not load chats (${response.status})`);
      const result = await response.json() as { chats: Chat[]; next: string | null; made_from?: MadeFrom };
      return { items: result.chats, next: result.next, meta: result.made_from ?? null };
    }, (chat) => chat.session_id, setList, 20, 200);
  }
  useEffect(() => { void owner.current!.reload(pageId); }, [pageId, openId]);
  // a chat write anywhere (rename, state, first message) loads this list again, as the sidebar does
  useEffect(() => subscribeRowWrites(() => void owner.current!.reload(pageId)), [pageId]);
  useEffect(() => () => owner.current!.dispose(), []);
  return {
    chats: list.items ?? [],
    ready: list.items !== null,
    loading: list.loading,
    error: list.error,
    next: list.next,
    madeFrom: list.meta,
    more: () => void owner.current!.more(),
    reload: () => void owner.current!.reload(pageId),
  };
}
