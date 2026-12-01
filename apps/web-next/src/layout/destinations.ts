const chatTitles = [
  ["eval-stack test fails on cold start", "approval"],
  ["budget page: move categories into a data tool", "question"],
  ["composer drops images on paste in safari", "15:07"],
  ["compare two ways to store page revisions", "11:46"],
  ["release notes for 0.9", "Sun"],
  ["backup rotation for the media server", "Sat"],
  ["training log: weekly volume chart", "Fri"],
  ["why is the docker build cache cold", "Thu"],
];
const pageTitles = [
  ["Reading list", "building"], ["Training log"], ["Monthly budget"], ["CI flake tracker"],
  ["Recipe box"], ["Plant watering schedule", "failed"], ["Conference talk outline"],
  ["Home network inventory"], ["Weekly meal plan"], ["Bike maintenance log"],
  ["Tax documents 2026"], ["Gym equipment checklist"],
];

export type Destination = { path: string; title: string; kind: "chat" | "page" | "command"; meta?: string };
function entries(kind: "chat" | "page", titles: string[][]): Destination[] {
  return titles.map(([title, meta], index) => ({
    path: index === 0 ? `/${kind}s` : `/${kind}s/${title.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
    title, kind, meta,
  }));
}
export const chats = entries("chat", chatTitles);
export const pages = entries("page", pageTitles);
export const settings: Destination = { path: "/settings", title: "Settings", kind: "command" };
export const home: Destination = { path: "/", title: "New tab", kind: "command" };
// shortcut: one shared draft per kind until the chat and page slices create real ones.
export const newChat: Destination = { path: "/chats/new", title: "New chat", kind: "chat" };
export const newPage: Destination = { path: "/pages/new", title: "New page", kind: "page" };
export const destinations = [...pages, ...chats, newChat, newPage, settings, home];
export function destination(path: string) {
  return destinations.find((item) => item.path === path.replace(/\/$/, "") || item.path === path) ?? home;
}
