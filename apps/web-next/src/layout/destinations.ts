const pageTitles = [
  ["Reading list", "building"], ["Training log"], ["Monthly budget"], ["CI flake tracker"],
  ["Recipe box"], ["Plant watering schedule", "failed"], ["Conference talk outline"],
  ["Home network inventory"], ["Weekly meal plan"], ["Bike maintenance log"],
  ["Tax documents 2026"], ["Gym equipment checklist"],
];

export type Destination = { path: string; title: string; kind: "chat" | "page" | "command"; meta?: string };
// shortcut: fixture pages until the pages catalog slice replaces them.
export const pages: Destination[] = pageTitles.map(([title, meta], index) => ({
  path: index === 0 ? "/pages" : `/pages/${title.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
  title, kind: "page", meta,
}));
export const settings: Destination = { path: "/settings", title: "Settings", kind: "command" };
export const home: Destination = { path: "/", title: "New tab", kind: "command" };
// shortcut: one shared draft per kind until the chat and page slices create real ones.
export const newChat: Destination = { path: "/chats/new", title: "New chat", kind: "chat" };
export const newPage: Destination = { path: "/pages/new", title: "New page", kind: "page" };
export const commands = [newChat, newPage, settings, home];
const fixed = [...pages, ...commands];
// a chat's route is its zeta session id, so a tab and a URL name one chat whatever its title becomes.
export const chatDestination = (sessionId: string, title: string): Destination => ({ path: `/chats/${encodeURIComponent(sessionId)}`, title, kind: "chat" });
export function destination(path: string, title = "Chat") {
  const trimmed = path.replace(/(.)\/$/, "$1");
  const known = fixed.find((item) => item.path === trimmed);
  if (known) return known;
  const chat = /^\/chats\/([^/]+)$/.exec(trimmed);
  if (!chat) return home;
  try { return chatDestination(decodeURIComponent(chat[1]!), title); } catch { return home; }
}
