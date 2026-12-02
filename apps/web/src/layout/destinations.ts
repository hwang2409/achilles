export type Destination = { path: string; title: string; kind: "chat" | "page" | "command"; meta?: string; openHealth?: true };
export const settings: Destination = { path: "/settings", title: "Settings", kind: "command" };
export const home: Destination = { path: "/", title: "New tab", kind: "command" };
// one draft tab per kind: its first send turns it into the chat or page it created.
export const newChat: Destination = { path: "/chats/new", title: "New chat", kind: "chat" };
export const newPage: Destination = { path: "/pages/new", title: "New page", kind: "page" };
// page ids are hex (or "home"), so this path never names a page.
export const archivedPages: Destination = { path: "/pages/archived", title: "Archived pages", kind: "command" };
// zeta session ids are generated, never this word, so this path never names a chat.
export const archivedChats: Destination = { path: "/chats/archived", title: "Archived chats", kind: "command" };
export const commands = [archivedChats, archivedPages, settings, home];
// a chat's route is its zeta session id, and a page's its page id, so a tab and a URL name one thing whatever its title becomes.
export const chatDestination = (sessionId: string, title: string): Destination => ({ path: `/chats/${encodeURIComponent(sessionId)}`, title, kind: "chat" });
export const pageDestination = (id: string, title: string): Destination => ({ path: `/pages/${encodeURIComponent(id)}`, title, kind: "page" });
export const destinationHref = (item: Destination) => item.openHealth ? `${item.path}?panel=health` : item.path;
/** The page id a page tab shows, or null for any other tab. */
export function pageIdOf(item: Destination) {
  const match = item.kind === "page" && item.path !== newPage.path ? /^\/pages\/([^/]+)$/.exec(item.path) : null;
  try { return match ? decodeURIComponent(match[1]!) : null; } catch { return null; }
}
/** The session a chat tab shows, or null for the new-chat draft and every other tab. */
export function chatIdOf(item: Destination) {
  const match = item.kind === "chat" && item.path !== newChat.path ? /^\/chats\/([^/]+)$/.exec(item.path) : null;
  try { return match ? decodeURIComponent(match[1]!) : null; } catch { return null; }
}
export function destination(path: string, title?: string) {
  const trimmed = path.replace(/(.)\/$/, "$1");
  const known = [newChat, newPage, ...commands].find((item) => item.path === trimmed);
  if (known) return known;
  const match = /^\/(chats|pages)\/([^/]+)$/.exec(trimmed);
  if (!match) return home;
  try {
    const id = decodeURIComponent(match[2]!);
    return match[1] === "chats" ? chatDestination(id, title ?? "Chat") : pageDestination(id, title ?? "Page");
  } catch { return home; }
}
