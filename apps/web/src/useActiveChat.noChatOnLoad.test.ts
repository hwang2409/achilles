import "./test-dom";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act, createElement } from "react";
import { render, type RenderResult } from "@testing-library/react";
import { useActiveChat } from "./useActiveChat";

// A page load is never a send: loading home, a page, /questions or a deep link any number of times sends no `new_session`.
// zeta holds one chat per client; "held" is open in another tab, "lost" is a home chat zeta no longer has.
const originalGlobals = {
  localStorage: globalThis.localStorage, location: globalThis.location, history: globalThis.history,
  addEventListener: globalThis.addEventListener, removeEventListener: globalThis.removeEventListener, fetch: globalThis.fetch,
};
let mounted: RenderResult | null = null;
const setGlobals = (values: Record<string, unknown>) => {
  for (const [key, value] of Object.entries(values)) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
};
beforeEach(() => { sessionStorage.clear(); });
afterEach(async () => {
  if (mounted) await act(async () => { mounted?.unmount(); });
  mounted = null;
  setGlobals(originalGlobals);
});

class MemoryStorage implements Storage {
  readonly values = new Map<string, string>();
  get length() { return this.values.size; }
  clear() { this.values.clear(); }
  getItem(key: string) { return this.values.get(key) ?? null; }
  key(index: number) { return [...this.values.keys()][index] ?? null; }
  removeItem(key: string) { this.values.delete(key); }
  setItem(key: string, value: string) { this.values.set(key, value); }
}
const clock = { setTimeout: () => 0, clearTimeout: () => {} };

type Scenario = { name: string; home: string | null; newest: "held" | "sent" | null };
const scenarios: Scenario[] = [
  { name: "no chat yet", home: null, newest: null },
  { name: "a lost home chat", home: "lost", newest: null },
  { name: "the newest chat held by another tab", home: null, newest: "held" },
];
// the deep link names a chat of a page the other routes do not open
const routes = ["/", "/notes", "/questions", "/archive?chat=sent"];
const LOADS = 3;

test.each(scenarios)("loading home, a page, /questions and a deep link: $name, sends no new_session", async (scenario) => {
  const location = { pathname: "/", search: "", hash: "", href: "http://achilles.test/", origin: "http://achilles.test", assign() {} };
  const go = (path: string) => { const url = new URL(path, location.href); Object.assign(location, { pathname: url.pathname, search: url.search, hash: url.hash, href: url.href }); };
  const page = (key: string) => ({ id: key, route: key === "home" ? "/" : `/${key}`, title: key, zeta_session_id: key === "home" ? scenario.home : null, workspace: "/tmp", create_mode: false, approval_mode: "allow" });
  const listed = (id: string, pageId: string) => ({ purpose: "chat" as const, session_id: id, page_id: pageId, title: id, last_state: "idle", message_sent: true });
  // the deep link's chat is always listed; the newest chat of the other pages is the scenario's
  const chats = () => [...(scenario.newest ? ["home", "notes", "questions"].map((pageId) => listed(scenario.newest!, pageId)) : []), listed("sent", "archive")];
  setGlobals({
    localStorage: new MemoryStorage(), location,
    history: { state: null, pushState(_state: unknown, _title: string, path: string) { go(path); }, replaceState(_state: unknown, _title: string, path: string) { go(path); } },
    addEventListener() {}, removeEventListener() {},
    fetch: async (input: string | URL | Request) => {
      const url = String(input);
      const pageMatch = url.match(/^\/api\/pages\/([a-z]+)$/);
      if (pageMatch) return Response.json(page(pageMatch[1]!));
      if (/^\/api\/pages\/[a-z]+\/credential$/.test(url)) return Response.json({ credential: "synthetic" });
      if (url.startsWith("/api/chats?")) return Response.json({ chats: chats(), next: null });
      if (url.startsWith("/api/chats/")) return new Response(null, { status: 204 });
      throw new Error(`unexpected fetch ${url}`);
    },
  });
  const sent: string[] = [];
  const zeta = {
    features: ["session_mcp_bindings", "session_replay_seq"],
    request: async (method: string, params?: { session_id?: string }) => {
      sent.push(method);
      if (method === "resume") {
        if (params?.session_id === "held") throw Object.assign(new Error("session is controlled by another client"), { code: -32014, data: { code: "session_controlled", session_id: "held" } });
        if (params?.session_id === "lost") throw Object.assign(new Error("session not found"), { code: -32014, data: { code: "session_not_found" } });
        return { session: { name: null } };
      }
      if (method === "new_session") return { session: { session_id: "fresh" } };
      if (method === "session_settings") return { model: "offline", approval_mode: "allow" };
      if (method === "session_history_and_subscribe") return { messages: [], next_before: null, status: { state: "idle", pending_approvals: [] } };
      if (method === "status") return { session: null, state: "idle" };
      throw new Error(`unexpected ${method}`);
    },
    replay: async (_id: string, refresh: () => Promise<unknown[]>) => { await refresh(); return { store: { getState: () => ({ outline: [] }), resync() {} }, release() {} }; },
    replayRevision: () => 1,
    finishReplay: () => true,
  };
  let active!: ReturnType<typeof useActiveChat>;
  const Harness = () => { active = useActiveChat(zeta as never, true, clock as never, true); return null; };
  const shown: string[] = [];
  for (const route of routes) {
    for (let load = 0; load < LOADS; load += 1) {
      go(route);
      // a page load: a new hook with nothing kept in memory
      if (mounted) await act(async () => { mounted?.unmount(); });
      await act(async () => { mounted = render(createElement(Harness)); });
      for (let flush = 0; flush < 60; flush += 1) await act(async () => {});
      shown.push(`${route} ${active.state.phase}${active.state.phase === "ready" ? ` ${active.state.sessionId}` : active.state.phase === "error" ? ` ${active.state.error}` : ""}`);
    }
  }
  expect(sent.filter((method) => method === "new_session"), `a page load made a zeta session (shown: ${shown.join(", ")})`).toEqual([]);
  // each load shows the page's new-chat box, or the deep link's chat
  expect(shown).toEqual(routes.flatMap((route) => Array.from({ length: LOADS }, () => `${route} ${route.includes("chat=") ? "ready sent" : "empty"}`)));
});
