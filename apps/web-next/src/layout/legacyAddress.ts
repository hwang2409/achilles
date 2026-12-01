import { chatDestination, destination, home, pageDestination } from "./destinations";

/** The current address an old app address names, or null when `url` is already a current address (it is left as is, with
 * no request). Only an unknown path costs a request: it may be an old page route, so the server resolves it to its page.
 * Old query keys and hashes are dropped. */
export function legacyAddress(url: { pathname: string; search: string }, fetcher: typeof fetch = fetch): string | Promise<string> | null {
  // a chat's session id names it exactly, whichever page or path the old address put it under
  const chat = new URLSearchParams(url.search).get("chat");
  if (chat) return chatDestination(chat, "").path;
  const path = url.pathname.replace(/(.)\/$/, "$1");
  if (path === "/" || destination(path) !== home) return null;
  const health = /^\/pages\/health\/([^/]+)$/.exec(path);
  if (health) {
    try { return pageDestination(decodeURIComponent(health[1]!), "").path; } catch { return home.path; }
  }
  if (path === "/create") return "/pages/new";
  if (path === "/settings/accounts" || path === "/accounts") return "/settings#accounts";
  if (/^\/(settings|connections|telemetry)(\/|$)/.test(path)) return "/settings";
  if (path === "/chats" || path === "/skills" || path === "/agent-profiles" || /^\/(agents|sessions|projects|mcp)(\/|$)/.test(path)) return home.path;
  try { decodeURIComponent(path); } catch { return home.path; }
  // the server reserves the old place names above, so no page route can hide behind them
  return fetcher(`/api/pages${path}`, { cache: "no-store" })
    .then(async (response) => response.ok ? pageDestination(((await response.json()) as { id: string }).id, "").path : home.path)
    .catch(() => home.path);
}
