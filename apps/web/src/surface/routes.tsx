export type SurfaceGroup = "work" | "library" | "manage";

type Entry = {
  id: string;
  label: string;
  group?: SurfaceGroup;
  capability: "agent" | "read" | "manage";
  icon: string;
  children?: true;
  // a Settings page: its own address under /settings, never a sidebar place of its own
  path?: string;
  parent?: "settings";
};

// Order here is the order in both navigation and the palette.
export const surfaceRoutes = ([
  // "/" and /chats show the home page and its chats, so the place is named Home
  { id: "chats", label: "home", group: "work", capability: "agent", icon: "M2 7.5 8 2.5l6 5 M3.5 6.5V13.5h9V6.5" },
  { id: "pages", label: "pages", group: "work", capability: "agent", icon: "M4 2h5l3 3v9H4z M9 2v4h3" },
  { id: "agents", label: "agents", group: "work", capability: "read", icon: "M6 2h4v4H6z M2 10h4v4H2z M10 10h4v4h-4z M8 6v2 M4 10V8h8v2", children: true },
  { id: "sessions", label: "sessions", group: "work", capability: "read", icon: "M3 4h10 M3 8h10 M3 12h7", children: true },
  { id: "projects", label: "projects", group: "work", capability: "read", icon: "M2 4h5l2 2h5v7H2z", children: true },
  { id: "skills", label: "skills", group: "library", capability: "read", icon: "M3 3h10v10H3z M6 3v10" },
  { id: "agent-profiles", label: "agent profiles", group: "library", capability: "read", icon: "M10 5a2 2 0 1 1-4 0 2 2 0 1 1 4 0z M3 13a5 5 0 0 1 10 0" },
  { id: "settings", label: "settings", group: "manage", capability: "manage", icon: "M8 5.5a2.5 2.5 0 1 1 0 5 2.5 2.5 0 1 1 0-5z M8 1.5v2 M8 12.5v2 M1.5 8h2 M12.5 8h2 M3.4 3.4l1.4 1.4 M11.2 11.2l1.4 1.4 M3.4 12.6l1.4-1.4 M11.2 4.8l1.4-1.4" },
  { id: "accounts", label: "accounts", path: "/settings/accounts", parent: "settings", capability: "manage", icon: "M2 4h12v8H2z M4 7h3 M4 9h6" },
  { id: "connections", label: "connections", path: "/settings/connections", parent: "settings", capability: "manage", icon: "M5 2v3 M11 2v3 M4 5h8v3a4 4 0 0 1-8 0z M8 12v2", children: true },
  { id: "telemetry", label: "telemetry", path: "/settings/telemetry", parent: "settings", capability: "read", icon: "M1 8h3l2-4 3 8 2-4h4", children: true },
  { id: "create", label: "create", capability: "agent", icon: "m8 2 6 6-6 6-6-6z" },
] satisfies Entry[]).map((entry, order) => {
  const { path = `/${entry.id}`, parent } = entry as Entry;
  return { ...entry, path, parent, order, match: (pathname: string) => pathname === path || (entry.id === "pages" && pathname.startsWith(`${path}/health/`)) || (entry.children === true && pathname.startsWith(`${path}/`)) };
});

export type SurfaceRoute = (typeof surfaceRoutes)[number];
export const matchSurfaceRoute = (pathname: string) => surfaceRoutes.find((route) => route.match(pathname));
export const chatsRoute = surfaceRoutes[0];
export const pagesRoute = surfaceRoutes[1];
export const connectionsRoute = surfaceRoutes.find((route) => route.id === "connections")!;
export const createRoute = surfaceRoutes.find((route) => route.id === "create")!;
export const settingsRoute = surfaceRoutes.find((route) => route.id === "settings")!;
export const telemetryRoute = surfaceRoutes.find((route) => route.id === "telemetry")!;

/** A Settings page's address, with this tab's query (theme) kept. */
export const settingsHref = (page?: "accounts" | "connections" | "telemetry") => surfaceHref(page ? `${settingsRoute.path}/${page}` : settingsRoute.path);

// Accounts, Connections and Telemetry were sidebar places of their own; Settings holds them now. an old address
// (a bookmark, a link in a chat) gets its new one, with the rest of the path and the hash kept. the old
// #telemetry, #browser and #zeta-defaults sections of /settings are pages or plain /settings now.
const MOVED = ["accounts", "connections", "telemetry"];
const SETTINGS_SECTIONS: Record<string, string> = { "#telemetry": "/settings/telemetry", "#browser": "/settings", "#zeta-defaults": "/settings" };
/** The new path (with the hash to keep) for an old Settings address, or null when the address is current. */
export function canonicalPath(address: string, hash: string): string | null {
  // one trailing slash on a place with no pages under it (`/settings/`, `/settings/accounts/`) is that place
  const trimmed = address.length > 1 && address.endsWith("/") ? address.slice(0, -1) : null;
  const pathname = trimmed !== null && surfaceRoutes.some((route) => route.children !== true && route.path === trimmed) ? trimmed : address;
  if (pathname === settingsRoute.path) return SETTINGS_SECTIONS[hash] ?? (pathname === address ? null : `${pathname}${hash}`);
  // a Settings address with no page behind it (`/settings/foo`) opens General, not the chat page's "page not found"
  if (pathname.startsWith(`${settingsRoute.path}/`) && !surfaceRoutes.some((route) => route.parent === settingsRoute.id && (pathname === route.path || (route.children === true && pathname.startsWith(`${route.path}/`)))))
    return settingsRoute.path;
  const moved = MOVED.find((id) => pathname === `/${id}` || pathname.startsWith(`/${id}/`));
  if (!moved) return pathname === address ? null : `${pathname}${hash}`;
  const rest = pathname.slice(moved.length + 1);
  // `/accounts/` has no pages under it: it is the Accounts page
  return `${settingsRoute.path}/${moved}${moved === "accounts" ? "" : rest}${hash}`;
}

export const surfaceHref = (path: string) => {
  const url = new URL(path, location.href);
  url.search = location.search;
  url.searchParams.delete("chat");
  return `${url.pathname}${url.search}`;
};

export const newChatIntent = "#new-chat";
export const continueChatIntent = "#continue-chat";
// the "needs you" link: the chat focuses its pending approval when it loads
export const approvalIntent = "#approval";
