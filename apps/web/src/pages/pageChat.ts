import type { ActiveChatSnapshot } from "../chat/activeChatOwner";

/**
 * The chat a page tab's pane names. `held` is what the pane named before: undefined (not known yet), null (the page had
 * no chat, so the first send creates one), or a session. Only an answer about this page counts, so another page's chat
 * never shows here. A new chat stays null until its first send settles: the composer slot that sends it must stay mounted.
 */
export function pageChatSession(chat: ActiveChatSnapshot, pageId: string, held: string | null | undefined): string | null | undefined {
  if (held === null) return null;
  if (chat.phase === "empty") return chat.pageId === pageId ? null : held;
  const open = chat.phase === "ready" ? chat : chat.phase === "loading" || chat.phase === "busy" || chat.phase === "offline" ? chat.previous : null;
  return open?.pageId === pageId ? open.sessionId : held;
}
