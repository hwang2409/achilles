import { beforeEach, expect, spyOn, test } from "bun:test";
import { act, render, renderHook } from "@testing-library/react";
import { createElement } from "react";
import { createRunStore, type RunEvent } from "@fulcrum/core";
import type { ZetaClient } from "@fulcrum/zeta";
import type { Connection, ConnectionState } from "../zeta/connection";
import * as negotiation from "../zeta/connection";
import { holdAttached, readHeld, parkedRows } from "../zeta/parked";
import { teeRunEnds, TURN_END_RETRY_LIMIT } from "../zeta/turnEnd";
import { createActiveChatOwner, cutTitle, type ActiveChatSnapshot } from "./activeChatOwner";
import { ChatPane } from "./ChatWorkspace";
import { connectionView } from "../layout/Status";
import { useActiveChat } from "./useActiveChat";

beforeEach(() => { sessionStorage.clear(); });

const idle = { state: "idle", pending_approvals: [] };
const joined = (status: { state: string; pending_approvals: unknown[] } = idle) => ({ messages: [], next_before: null, status });
const row = (id: string, page = "home", from_pane = true) => ({ session_id: id, page_id: page, title: id, message_sent: true, from_pane });
const refusal = (reason: string, id: string) => Object.assign(new Error(reason), { data: { code: reason, session_id: id } });
const turnRunning = Object.assign(new Error("a turn is already running"), { code: -32004 });
type Rpc = { session_id?: string; approval_mode?: string; mcp_bindings?: unknown[] };
const DEFAULT = Symbol();

function zeta(reply: (method: string, params: Rpc) => unknown = () => DEFAULT, features = ["resume_attach"]) {
  const requests: Array<[string, Rpc]> = [];
  const releases: string[] = [];
  const events: RunEvent[] = [];
  let active: string | null = null;
  const fake = {
    features: ["session_mcp_bindings", "session_replay_seq", ...features],
    async request(method: string, params: Rpc) {
      requests.push([method, params]);
      const answer = await reply(method, params);
      if (answer !== DEFAULT) return answer;
      if (method === "resume") { active = params.session_id!; return { session: { session_id: active } }; }
      if (method === "status") return { ...idle, session: active ? { session_id: active } : null };
      if (method === "session_settings") return { model: "offline", approval_mode: "allow" };
      if (method === "session_history_and_subscribe") return joined();
      throw new Error(`unexpected ${method}`);
    },
    async replay(id: string, load: () => Promise<RunEvent[]>) {
      const store = createRunStore((flush) => flush());
      for (const event of await load()) { events.push(event); store.dispatch(event); }
      return { store, release: () => { releases.push(id); } };
    },
    async openSessionReplay(id: string) {
      return { store: createRunStore((flush) => flush()), state: { replay: { phase: "joined" } }, release: () => { releases.push(id); } };
    },
    replayRevision: () => 1,
  };
  return { client: fake as unknown as ZetaClient, requests, releases, events, methods: () => requests.map(([method]) => method) };
}

function connection(client: ZetaClient, authority: "observer" | "controller" = "controller", fixedSessionId: string | null = null) {
  let state: ConnectionState = { phase: "connected", authority };
  let socket: ZetaClient | null = client;
  const listeners = new Set<() => void>();
  const conn = {
    fixedSessionId, selectInteraction() {},
    get state() { return state; }, get client() { return socket; },
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  } as unknown as Connection;
  return { conn, listeners, set(next: ZetaClient | null, role = authority) {
    socket = next;
    state = next ? { phase: "connected", authority: role } : { phase: "connecting", attempt: 1, lost: true };
    for (const listener of [...listeners]) listener();
  } };
}

function server({ home = null, rows = [row("chat")] }: { home?: string | null; rows?: Array<ReturnType<typeof row> & { titled_by_user?: boolean; first_title?: string }> } = {}) {
  const urls: string[] = [];
  const writes: string[] = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    urls.push(url);
    if (init?.method && init.method !== "GET") writes.push(`${init.method} ${url}`);
    if (url.endsWith("/credential")) return Response.json({ credential: "synthetic-page" });
    if (url.startsWith("/api/pages/")) return Response.json({ id: url.split("/").at(-1), zeta_session_id: url === "/api/pages/home" ? home : null, workspace: "/tmp" });
    if (url.startsWith("/api/chats?")) {
      // the server's filters: a page's rows, only those its pane made, unsent ones only when named
      const query = new URL(url, "http://achilles.test").searchParams;
      const chats = rows.filter((chat) => (chat.message_sent || chat.session_id === query.get("include"))
        && (!query.has("page") || chat.page_id === query.get("page")) && (query.get("pane") !== "1" || chat.from_pane));
      return Response.json({ chats, next: null });
    }
    if (url.startsWith("/api/chats/")) return new Response(null, { status: 204 });
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;
  return { fetcher, urls, writes };
}

function fixture(options: { rpc?: Parameters<typeof zeta>[0]; features?: string[]; fixedSessionId?: string; role?: "observer" | "controller"; server?: ReturnType<typeof server>; clock?: ManualClock } = {}) {
  const runtime = zeta(options.rpc, options.features);
  const live = connection(runtime.client, options.role, options.fixedSessionId);
  const api = options.server ?? server();
  const owner = createActiveChatOwner(live.conn, { fetcher: api.fetcher, clock: options.clock });
  return { ...runtime, ...live, ...api, owner };
}

// All fake work uses only promise reactions. Bound every wait without changing the application clock.
async function until<T>(check: () => T | false): Promise<T> {
  for (let i = 0; i < 200; i++) { const result = check(); if (result) return result; await Promise.resolve(); }
  throw new Error("expected event did not happen");
}
const phase = <P extends ActiveChatSnapshot["phase"]>(owner: ReturnType<typeof createActiveChatOwner>, wanted: P) => until(() => {
  const state = owner.getSnapshot();
  return state.phase === wanted && (state as Extract<ActiveChatSnapshot, { phase: P }>);
});

class ManualClock {
  readonly timers = new Map<number, { callback: () => void; at: number }>();
  now = 0;
  count = 0;
  setTimeout = ((callback: () => void, ms: number) => { this.timers.set(++this.count, { callback, at: this.now + ms }); return this.count; }) as typeof setTimeout;
  clearTimeout = ((id: number) => { this.timers.delete(id); }) as typeof clearTimeout;
  advance(ms: number) {
    this.now += ms;
    for (const [id, timer] of [...this.timers]) if (timer.at <= this.now) { this.timers.delete(id); timer.callback(); }
  }
}

const explicit = { pageKey: "home", sessionId: "chat" };

test("a slow attachment can retry without accepting its late answer", async () => {
  const firstResume = Promise.withResolvers<unknown>();
  const clock = new ManualClock();
  let resumes = 0;
  const f = fixture({ clock, rpc: (method) => method !== "resume" ? DEFAULT : ++resumes === 1 ? firstResume.promise : { session: { name: "new attachment" } } });
  try {
    f.owner.select(explicit);
    await until(() => resumes === 1);
    expect(f.owner.getSnapshot()).toMatchObject({ phase: "loading", slow: false });
    clock.advance(15_000);
    expect(f.owner.getSnapshot()).toMatchObject({ phase: "loading", slow: true });
    f.owner.retry();
    expect(await phase(f.owner, "ready")).toMatchObject({ title: "new attachment" });
    expect(resumes).toBe(2);
    firstResume.resolve({ session: { name: "late old attachment" } });
    await until(() => clock.timers.size === 0);
    clock.advance(15_000);
    expect(f.owner.getSnapshot()).toMatchObject({ phase: "ready", title: "new attachment" });
  } finally { firstResume.resolve(null); f.owner.dispose(); }
});

test("opening a page without a named chat lands on the newest chat, not its home mapping; reconnect opens that same chat", async () => {
  const f = fixture({ server: server({ home: "first", rows: [row("other", "books"), row("latest"), row("first")] }) });
  try {
    const hook = renderHook(() => useActiveChat(f.owner));
    try {
      await act(async () => { f.owner.select({ pageKey: "home" }); await phase(f.owner, "ready"); });
      expect(hook.result.current).toMatchObject({ phase: "ready", sessionId: "latest" });
      expect(f.methods().slice(0, 3)).toEqual(["resume", "session_settings", "session_history_and_subscribe"]);
      const next = zeta();
      await act(async () => { f.set(null); f.set(next.client); await phase(f.owner, "ready"); });
      expect(hook.result.current).toMatchObject({ phase: "ready", sessionId: "latest" });
      expect(next.requests.filter(([method]) => method === "resume")).toEqual([["resume", expect.objectContaining({ session_id: "latest" })]]);
      expect(f.releases).toEqual(["latest"]);
    } finally { hook.unmount(); }
  } finally { f.owner.dispose(); }
});

test("the home pane opens none of home's plain chats, not even its mapping", async () => {
  const f = fixture({ server: server({ home: "plain", rows: [row("plain", "home", false), row("other plain", "home", false)] }) });
  try {
    f.owner.select({ pageKey: "home" });
    expect(await phase(f.owner, "empty")).toMatchObject({ phase: "empty", pageId: "home" });
    expect(f.methods()).toEqual([]);
  } finally { f.owner.dispose(); }
});

test("a lost newest chat falls back to the home chat without changing the mapping", async () => {
  const f = fixture({ server: server({ home: "first", rows: [row("lost"), row("first")] }), rpc(method, params) {
    if (method === "resume" && params.session_id === "lost") throw refusal("session_not_found", "lost");
    return DEFAULT;
  } });
  try {
    f.owner.select({ pageKey: "home" });
    expect(await phase(f.owner, "ready")).toMatchObject({ sessionId: "first" });
    expect(f.writes.filter((write) => write.includes("/api/pages/home/session"))).toEqual([]);
    expect(f.methods()).not.toContain("new_session");
  } finally { f.owner.dispose(); }
});

test.each([
  { name: "no chat yet", home: null, newest: null },
  { name: "a lost home chat", home: "lost", newest: null },
  { name: "the newest chat held by another tab", home: null, newest: "held" },
])("loading home, a page, questions and a deep link three times makes no session: $name", async ({ home, newest }) => {
  const routes = ["home", "notes", "questions", "archive"];
  const api = server({ home, rows: [...(newest ? routes.slice(0, 3).map((page) => row(newest, page)) : []), row("sent", "archive")] });
  const shown: string[] = [];
  const sent: string[] = [];
  for (const pageKey of routes) {
    for (let i = 0; i < 3; i++) {
      const f = fixture({ server: api, rpc(method, { session_id: id }) {
        if (method === "resume" && id === "lost") throw refusal("session_not_found", id);
        if (method === "resume" && id === "held") throw refusal("session_controlled", id);
        return DEFAULT;
      } });
      try {
        f.owner.select({ pageKey, sessionId: pageKey === "archive" ? "sent" : null });
        const state = await until(() => { const next = f.owner.getSnapshot(); return next.phase !== "loading" && next; });
        shown.push(`${pageKey} ${state.phase}${state.phase === "ready" ? ` ${state.sessionId}` : state.phase === "error" ? ` ${state.error}` : ""}`);
        sent.push(...f.methods());
      } finally { f.owner.dispose(); }
    }
  }
  expect(sent.filter((method) => method === "new_session"), `shown: ${shown.join(", ")}`).toEqual([]);
  expect(shown).toEqual(routes.flatMap((route) => Array.from({ length: 3 }, () => `${route} ${route === "archive" ? "ready sent" : "empty"}`)));
});

test("a user-set title is not overwritten by Zeta's auto-name; clearing it reverts to the first-message title", async () => {
  const fetch = server({ rows: [{ ...row("chat"), title: "bird notes", first_title: "second chat about birds", titled_by_user: true }] });
  const f = fixture({ server: fetch, rpc: (method) => method === "resume" ? { session: { name: "zeta auto name" } } : DEFAULT });
  const noName = fixture({ server: fetch });
  try {
    f.owner.select(explicit);
    expect(await phase(f.owner, "ready")).toMatchObject({ title: "bird notes" });
    expect(f.writes).toEqual([]);
    noName.owner.select(explicit);
    expect(await phase(noName.owner, "ready")).toMatchObject({ title: "bird notes", autoTitle: "second chat about birds" });
  } finally { f.owner.dispose(); noName.owner.dispose(); }
});

test("the title cap keeps or drops a whole emoji", () => {
  expect(cutTitle(`  ${"a".repeat(199)}😀😀 `)).toBe(`${"a".repeat(199)}😀`);
  expect(cutTitle("😀".repeat(300))).toBe("😀".repeat(200));
});

test("disposal releases a lease acquired after the attachment became stale", async () => {
  const gate = Promise.withResolvers<unknown>();
  const f = fixture({ rpc: (method) => method === "status" ? gate.promise : DEFAULT });
  try {
    f.owner.select(explicit);
    await until(() => f.methods().includes("status"));
    f.owner.dispose();
    gate.resolve(idle);
    await until(() => f.releases.length === 1);
    expect(f.releases).toEqual(["chat"]);
    expect(f.listeners.size).toBe(0);
    expect(f.owner.getSnapshot()).toEqual({ phase: "idle" });
  } finally { gate.resolve(idle); f.owner.dispose(); }
});

test.each(["not listed", "lost in Zeta"])("a named missing session never opens another chat: %s", async (name) => {
  const f = fixture({ server: server({ home: "first", rows: name === "not listed" ? [row("first")] : [row("first"), row("chat")] }), rpc(method) {
    if (method === "resume") throw refusal("session_not_found", "chat");
    return DEFAULT;
  } });
  try {
    f.owner.select(explicit);
    expect(await phase(f.owner, "missing")).toEqual({ phase: "missing", pageId: "home", sessionId: "chat" });
    expect(f.requests.filter(([method]) => method === "resume").map(([, p]) => p.session_id)).toEqual(name === "not listed" ? [] : ["chat"]);
    expect(f.methods()).not.toContain("new_session");
    expect(f.methods()).not.toContain("session_history_and_subscribe");
    expect(f.writes).toEqual([]);
  } finally { f.owner.dispose(); }
});

test.each(["controller", "observer"] as const)("zeta's session_out_of_scope refusal shows the chat as another project's (%s)", async (role) => {
  const f = fixture({ role, rpc(method) {
    // a writer is refused at resume; an observer skips resume and is refused at the history read
    if (method === "resume" || method === "session_history_and_subscribe") throw Object.assign(new Error("out of scope"), { code: -32602, data: { code: "session_out_of_scope", session_id: "chat" } });
    return DEFAULT;
  } });
  try {
    f.owner.select(explicit);
    expect(await phase(f.owner, "missing")).toEqual({ phase: "missing", pageId: "home", sessionId: "chat", otherProject: true });
    expect(f.methods()).not.toContain("new_session");
  } finally { f.owner.dispose(); }
});

test.each(["observer", "controlled_elsewhere"] as const)("%s joins read-only without settings or row writes", async (access) => {
  const f = fixture({ role: access === "observer" ? "observer" : "controller", rpc(method, params) {
    // Refusal naming another session skips the reload grace retries.
    if (method === "resume") throw refusal("session_controlled", "other");
    if (method === "session_settings") {
      expect(params.session_id).toBe("chat");
      if (access === "controlled_elsewhere") throw new Error("chat is not attached here");
    }
    return DEFAULT;
  } });
  try {
    f.owner.select(explicit);
    expect(await phase(f.owner, "ready")).toMatchObject({ sessionId: "chat", canWrite: false, access, model: access === "observer" ? "offline" : null, approvalMode: access === "observer" ? "allow" : null });
    await expect(f.owner.setApprovalMode("chat", "ask")).rejects.toThrow("cannot change");
    f.owner.recordLastState("chat", "running");
    expect(f.writes).toEqual([]);
    expect(f.methods()).toEqual(access === "observer" ? ["session_history_and_subscribe", "status", "session_settings"] : ["resume", "session_history_and_subscribe", "status", "session_settings"]);
    if (access === "observer") expect(f.urls.some((url) => url.endsWith("/credential"))).toBe(false);
    expect(readHeld()).toEqual({ attached: null, parked: [] });
  } finally { f.owner.dispose(); }
});

test("a superseded resume cannot race the next target's attach and join", async () => {
  const first = Promise.withResolvers<unknown>();
  const f = fixture({ server: server({ rows: [row("chat"), row("next")] }), rpc: (method, p) => method === "resume" && p.session_id === "chat" ? first.promise : DEFAULT });
  try {
    f.owner.select(explicit);
    await until(() => f.methods().includes("resume"));
    f.owner.select({ pageKey: "home", sessionId: "next" });
    // The fake page, catalog, and credential reads use only promises. Let them drain
    // while the first resume is still held, so a missing barrier reaches the wire.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(f.urls.filter((url) => url === "/api/pages/home")).toHaveLength(2);
    expect(f.methods(), "the next resume must wait for the first reply").toEqual(["resume"]);
    first.resolve({ session: { name: "stale" } });
    expect(await phase(f.owner, "ready")).toMatchObject({ sessionId: "next" });
    expect(f.requests.filter(([method]) => method === "resume" || method === "session_history_and_subscribe").map(([m, p]) => `${m}:${p.session_id}`)).toEqual(["resume:chat", "resume:next", "session_history_and_subscribe:next"]);
  } finally { first.resolve(null); f.owner.dispose(); }
});

test("parked chats are reclaimed before attachment and resume without leaving a second lease", async () => {
  holdAttached("parked");
  const f = fixture({ server: server({ rows: [row("chat"), row("parked")] }), rpc(method) {
    if (method === "status") return { ...idle, parked_sessions: [{ session_id: "parked", state: "tool", pending_approvals: 1 }] };
    return DEFAULT;
  } });
  try {
    f.owner.select(explicit);
    await phase(f.owner, "ready");
    expect(f.requests.filter(([method]) => method === "resume" || method === "session_history_and_subscribe").map(([m, p]) => `${m}:${p.session_id}`)).toEqual(["resume:parked", "resume:chat", "session_history_and_subscribe:chat"]);
    expect(readHeld()).toEqual({ attached: "chat", parked: ["parked"] });
    expect(parkedRows(f.client)).toEqual([{ session_id: "parked", state: "tool", pending_approvals: 1 }]);
    f.owner.select({ pageKey: "home", sessionId: "parked" });
    expect(await phase(f.owner, "ready")).toMatchObject({ sessionId: "parked" });
    expect(f.releases).toEqual(["chat"]);
    expect(readHeld().attached).toBe("parked");
  } finally { f.owner.dispose(); }
  expect(f.releases).toEqual(["chat", "parked"]);
});

test("reload during approval binds page tools before the history join", async () => {
  let bound = false;
  const waiting = { state: "tool", pending_approvals: [{ request_id: "c1", tool_call: { id: "t1", name: "achilles__list_pages", arguments: {} }, delegated: false }] };
  const f = fixture({ rpc(method, params) {
    if (method === "resume") {
      expect(params.mcp_bindings).toEqual([{ server: "achilles", headers: { Authorization: "Bearer synthetic-page" } }]);
      bound = true;
      return { session: { session_id: "chat" }, attached: "live_turn" };
    }
    if (method === "session_history_and_subscribe") { expect(bound).toBe(true); return joined(waiting); }
    return DEFAULT;
  } });
  try {
    f.owner.select(explicit);
    expect(await phase(f.owner, "ready")).toMatchObject({ sessionId: "chat", rebind: false, canWrite: true });
    expect(bound ? "tool ran" : "tool error: MCP server achilles is not attached").toBe("tool ran");
    expect(JSON.stringify(f.owner.getSnapshot())).not.toContain("synthetic-page");
  } finally { f.owner.dispose(); }
});

test("a deferred rebind waits for idle, including bounded server-busy retries", async () => {
  const clock = new ManualClock();
  let idleNow = false;
  let permitResume = false;
  const f = fixture({ features: [], clock, rpc(method, params) {
    const status = { ...idle, state: idleNow ? "idle" : "running", session: { session_id: "chat" } };
    if (method === "status") return status;
    if (method === "session_history_and_subscribe") return joined(status);
    if (method === "resume" && !permitResume) throw turnRunning;
    return DEFAULT;
  } });
  let frame!: (text: string) => void;
  const transport = teeRunEnds({ onMessage(fn) { frame = fn; }, send() {}, close() {} }, () => f.client);
  transport.onMessage(() => {});
  const end = () => frame(JSON.stringify({ method: "event", params: { event: "agent_end", session_id: "chat", data: {} } }));
  try {
    f.owner.select(explicit);
    expect(await phase(f.owner, "ready")).toMatchObject({ rebind: true, approvalMode: "allow", canWrite: false });
    expect(f.methods()).not.toContain("resume");
    expect(f.methods()).not.toContain("set_settings");
    await until(() => clock.timers.size === 1);
    idleNow = true;
    for (let i = 0; i < TURN_END_RETRY_LIMIT; i++) {
      clock.advance(300);
      await until(() => f.methods().filter((method) => method === "resume").length === i + 1);
      if (i < TURN_END_RETRY_LIMIT - 1) await until(() => clock.timers.size === 1);
    }
    await until(() => clock.timers.size === 0);
    clock.advance(30_000);
    expect(f.methods().filter((method) => method === "resume")).toHaveLength(TURN_END_RETRY_LIMIT);
    permitResume = true;
    end();
    await until(() => { const state = f.owner.getSnapshot(); return state.phase === "ready" && state.canWrite; });
    expect(f.owner.getSnapshot()).toMatchObject({ rebind: false, approvalMode: "allow", canWrite: true });
    expect(f.methods()).not.toContain("set_settings");
  } finally { transport.close(); f.owner.dispose(); }
});

test("only a selected idle controller can change tool access, and reopening reads the confirmed mode", async () => {
  const policy = spyOn(negotiation, "approvalHello").mockReturnValue({ enforceApprovals: false, defaultMode: "allow", persistentGrantsAllowed: true });
  let mode = "allow";
  let busy = false;
  let refuse = false;
  const f = fixture({ rpc(method, params) {
    if (method === "session_settings") return { model: "offline", approval_mode: mode };
    if (method === "status" && busy) return { ...idle, state: "running" };
    if (method === "set_settings") {
      if (refuse) throw turnRunning;
      mode = params.approval_mode!;
      return { model: "offline", approval_mode: mode };
    }
    return DEFAULT;
  } });
  const writes = () => f.requests.filter(([method]) => method === "set_settings").map(([, params]) => params);
  try {
    f.owner.select(explicit);
    const ready = await phase(f.owner, "ready");
    expect(ready.approvalMode).toBe("allow");
    await expect(f.owner.setApprovalMode("other", "ask")).rejects.toThrow("cannot change");
    policy.mockReturnValue({ enforceApprovals: true, defaultMode: "ask", persistentGrantsAllowed: false });
    await expect(f.owner.setApprovalMode("chat", "ask")).rejects.toThrow("cannot change");
    policy.mockReturnValue({ enforceApprovals: false, defaultMode: "allow", persistentGrantsAllowed: true });
    busy = true;
    await expect(f.owner.setApprovalMode("chat", "ask")).rejects.toThrow("when the turn ends");
    expect(writes()).toEqual([]);
    busy = false;
    refuse = true;
    await expect(f.owner.setApprovalMode("chat", "ask")).rejects.toThrow("when the turn ends");
    expect(f.owner.getSnapshot()).toMatchObject({ approvalMode: "allow", approvalChanging: false });
    refuse = false;
    const changing = f.owner.setApprovalMode("chat", "ask");
    expect(f.owner.getSnapshot()).toMatchObject({ approvalMode: "allow", approvalChanging: true });
    await expect(f.owner.setApprovalMode("chat", "allow")).rejects.toThrow("cannot change");
    await changing;
    expect(f.owner.getSnapshot()).toMatchObject({ approvalMode: "ask", approvalChanging: false });
    f.set(null);
    await expect(f.owner.setApprovalMode("chat", "allow")).rejects.toThrow("cannot change");
    f.set(f.client, "observer");
    expect(await phase(f.owner, "ready")).toMatchObject({ approvalMode: "ask" });
    await expect(f.owner.setApprovalMode("chat", "allow")).rejects.toThrow("cannot change");
    f.set(null);
    f.set(f.client, "controller");
    expect(await phase(f.owner, "ready")).toMatchObject({ approvalMode: "ask" });
    await f.owner.setApprovalMode("chat", "allow");
    expect(f.owner.getSnapshot()).toMatchObject({ approvalMode: "allow" });
    expect(writes()).toEqual(["ask", "ask", "allow"].map((approval_mode) => ({ session_id: "chat", model: "offline", approval_mode })));
  } finally { f.owner.dispose(); policy.mockRestore(); }
});

const fixed = "a".repeat(32);
const fixedTarget = { pageKey: "home", sessionId: fixed };
const fixedFeatures = ["multi_controller", "shared_session_interaction"];
const permissive = { enforceApprovals: false, defaultMode: "allow", persistentGrantsAllowed: true } as const;
function fixedFixture(rpc?: Parameters<typeof zeta>[0]) {
  return fixture({ fixedSessionId: fixed, features: fixedFeatures, server: server({ rows: [row(fixed)] }), rpc });
}
function settingsFrames(client: ZetaClient) {
  let deliver!: (text: string) => void;
  const forwarded: string[] = [];
  const transport = teeRunEnds({ send() {}, close() {}, onMessage(fn) { deliver = fn; } }, () => client);
  transport.onMessage((text) => forwarded.push(text));
  return { forwarded, close: () => transport.close(), change(approval_mode: string, session_id = fixed) {
    deliver(JSON.stringify({ jsonrpc: "2.0", method: "event", params: {
      event: "session_settings_changed", session_id, data: { model: "offline", approval_mode },
    } }));
  } };
}

test("a fixed chat sends the exact participant settings form", async () => {
  const join = spyOn(negotiation, "supportsRequest").mockReturnValue(true);
  const policy = spyOn(negotiation, "approvalHello").mockReturnValue(permissive);
  const f = fixedFixture((method) => method === "set_settings" ? { model: "offline", approval_mode: "ask" } : DEFAULT);
  try {
    f.owner.select(fixedTarget);
    await phase(f.owner, "ready");
    await f.owner.setApprovalMode(fixed, "ask");
    expect(f.requests.filter(([method]) => method === "set_settings")).toEqual([
      ["set_settings", { session_id: fixed, approval_mode: "ask" }],
    ]);
  } finally { f.owner.dispose(); policy.mockRestore(); join.mockRestore(); }
});

test("a current fixed settings event updates the ready chat without a read", async () => {
  const join = spyOn(negotiation, "supportsRequest").mockReturnValue(true);
  const policy = spyOn(negotiation, "approvalHello").mockReturnValue(permissive);
  const f = fixedFixture();
  const frames = settingsFrames(f.client);
  try {
    f.owner.select(fixedTarget);
    await phase(f.owner, "ready");
    const before = f.methods();
    frames.change("ask");
    expect({ snapshot: f.owner.getSnapshot(), forwarded: frames.forwarded, methods: f.methods() }).toMatchObject({
      snapshot: { phase: "ready", sessionId: fixed, approvalMode: "ask", model: "offline" },
      methods: before,
    });
    expect(frames.forwarded).toHaveLength(1);
  } finally { frames.close(); f.owner.dispose(); policy.mockRestore(); join.mockRestore(); }
});

test("fixed settings cannot update a different, released, stale-socket, or disposed chat", async () => {
  const join = spyOn(negotiation, "supportsRequest").mockReturnValue(true);
  const f = fixedFixture();
  const next = zeta(undefined, fixedFeatures);
  const oldFrames = settingsFrames(f.client);
  const frames = settingsFrames(next.client);
  try {
    f.owner.select(fixedTarget);
    const ready = await phase(f.owner, "ready");
    oldFrames.change("ask", "b".repeat(32));
    oldFrames.change("ask", fixed.slice(0, 8));
    expect(f.owner.getSnapshot()).toBe(ready);
    f.owner.select({ pageKey: "home", sessionId: "other" });
    const loading = f.owner.getSnapshot();
    oldFrames.change("ask");
    expect(f.owner.getSnapshot()).toBe(loading);
    await phase(f.owner, "missing");
    expect(f.releases).toEqual([fixed]);
    const missing = f.owner.getSnapshot();
    oldFrames.change("ask");
    expect(f.owner.getSnapshot()).toBe(missing);

    f.owner.select(fixedTarget);
    await phase(f.owner, "ready");
    f.set(null);
    const offline = f.owner.getSnapshot();
    oldFrames.change("ask");
    expect(f.owner.getSnapshot()).toBe(offline);
    f.set(next.client);
    const rejoined = await phase(f.owner, "ready");
    oldFrames.change("ask");
    expect(f.owner.getSnapshot()).toBe(rejoined);
    frames.change("ask");
    expect(f.owner.getSnapshot()).toMatchObject({ approvalMode: "ask" });
    f.owner.dispose();
    const closed = f.owner.getSnapshot();
    frames.change("allow");
    expect(f.owner.getSnapshot()).toBe(closed);
  } finally { oldFrames.close(); frames.close(); f.owner.dispose(); join.mockRestore(); }
});

test("two retained participants converge on confirmed Ask and Allow, not on a refused write", async () => {
  const join = spyOn(negotiation, "supportsRequest").mockReturnValue(true);
  const policy = spyOn(negotiation, "approvalHello").mockReturnValue(permissive);
  let mode = "allow";
  let refuse = false;
  const error = Object.assign(refusal("approval_mode_enforced", fixed), { code: -32602 });
  const rpc = (method: string, params: Rpc) => {
    if (method === "set_settings") {
      if (refuse) throw error;
      mode = params.approval_mode!;
      for (const frame of frames) frame.change(mode);
    }
    return method === "session_settings" || method === "set_settings" ? { model: "offline", approval_mode: mode } : DEFAULT;
  };
  const clients = [fixedFixture(rpc), fixedFixture(rpc)];
  const [a, b] = clients;
  const frames = clients.map((f) => settingsFrames(f.client));
  try {
    for (const f of clients) f.owner.select(fixedTarget);
    const modes = () => clients.map(({ owner }) => owner.getSnapshot()).map((snap) => snap.phase === "ready" && snap.approvalMode);
    await Promise.all(clients.map((f) => phase(f.owner, "ready")));
    expect(modes()).toEqual(["allow", "allow"]);
    await a.owner.setApprovalMode(fixed, "ask");
    expect(modes()).toEqual(["ask", "ask"]);
    refuse = true;
    const untouched = a.owner.getSnapshot();
    const subscribed: unknown[] = [];
    const stop = b.owner.subscribe(() => {
      const snap = b.owner.getSnapshot();
      if (snap.phase === "ready") subscribed.push([snap.approvalMode, snap.model]);
    });
    try {
      await expect(b.owner.setApprovalMode(fixed, "allow")).rejects.toBe(error);
      expect(b.requests.filter(([method]) => method === "set_settings")).toEqual([["set_settings", { session_id: fixed, approval_mode: "allow" }]]);
      expect(subscribed).toEqual([["ask", "offline"], ["ask", "offline"]]);
      expect(a.owner.getSnapshot()).toBe(untouched);
      expect(mode).toBe("ask");
    } finally { stop(); }
    refuse = false;
    await b.owner.setApprovalMode(fixed, "allow");
    expect(modes()).toEqual(["allow", "allow"]);
  } finally {
    for (const frame of frames) frame.close();
    for (const f of clients) f.owner.dispose();
    policy.mockRestore(); join.mockRestore();
  }
});

test("enforced fixed settings disable the selector and send no write", async () => {
  const join = spyOn(negotiation, "supportsRequest").mockReturnValue(true);
  const policy = spyOn(negotiation, "approvalHello").mockReturnValue({ enforceApprovals: true, defaultMode: "ask", persistentGrantsAllowed: false });
  const f = fixedFixture((method) => method === "session_settings" ? { model: "offline", approval_mode: "ask" } : DEFAULT);
  try {
    f.owner.select(fixedTarget);
    const confirmed = await phase(f.owner, "ready");
    const ui = render(createElement(ChatPane, {
      owner: f.owner, connection: f.conn, view: connectionView(f.conn.state),
      keys: { enterSends: true, vim: false }, pageId: "home", sessionId: fixed, adopt() {},
    }));
    try {
      const selector = ui.getByRole("combobox", { name: "Tool access for this chat" }) as HTMLSelectElement;
      expect(selector.disabled).toBe(true);
      expect(selector.title).toBe("This server enforces approvals.");
      expect(selector.value).toBe("ask");
      const before = [...f.requests];
      await expect(f.owner.setApprovalMode(fixed, "allow")).rejects.toThrow("cannot change");
      expect(f.requests).toEqual(before);
      expect(f.owner.getSnapshot()).toBe(confirmed);
    } finally { ui.unmount(); }
  } finally { f.owner.dispose(); policy.mockRestore(); join.mockRestore(); }
});

test("a refused swap retains the old chat read-only until a retry succeeds", async () => {
  let full = true;
  const f = fixture({ server: server({ rows: [row("chat"), row("next")] }), rpc(method, params) {
    if (method === "resume" && params.session_id === "next" && full) throw Object.assign(new Error("parked limit"), { code: -32004, data: { reason: "parked_limit", parked: ["p1", "p2", "p3"] } });
    return DEFAULT;
  } });
  try {
    f.owner.select(explicit);
    const chat = await phase(f.owner, "ready");
    f.owner.select({ pageKey: "home", sessionId: "next" });
    expect(f.owner.getSnapshot()).toMatchObject({ phase: "loading", previous: { sessionId: "chat", canWrite: false } });
    const refusal = await phase(f.owner, "busy");
    expect(refusal).toMatchObject({ reason: "parked_limit", parked: ["p1", "p2", "p3"], previous: { sessionId: "chat", canWrite: false } });
    expect(refusal.previous?.store).toBe(chat.store);
    expect(f.releases).toEqual([]);
    f.owner.recordLastState("chat", "running");
    expect(f.writes).toEqual([]);
    expect(f.requests.filter(([method]) => method === "session_history_and_subscribe").map(([, p]) => p.session_id)).toEqual(["chat"]);
    full = false;
    f.owner.retry();
    expect(await phase(f.owner, "ready")).toMatchObject({ sessionId: "next", canWrite: true });
    expect(f.releases).toEqual(["chat"]);
  } finally { f.owner.dispose(); }
});

test("a tab that names only its session opens it on that session's page; an unknown one is missing", async () => {
  const f = fixture({ server: server({ rows: [row("other", "home"), row("chat", "p1")] }) });
  try {
    f.owner.select({ sessionId: "chat" });
    const settled = await until(() => { const state = f.owner.getSnapshot(); return state.phase !== "loading" && state; });
    expect(settled).toMatchObject({ phase: "ready", pageId: "p1", sessionId: "chat", canWrite: true });
    expect(f.requests.filter(([method]) => method === "resume").map(([, p]) => p.session_id)).toEqual(["chat"]);
    const pageReads = f.urls.filter((url) => url.startsWith("/api/pages/")).length;
    f.owner.select({ sessionId: "gone" });
    expect(await phase(f.owner, "missing")).toEqual({ phase: "missing", sessionId: "gone" });
    expect(f.urls.filter((url) => url.startsWith("/api/pages/")).length).toBe(pageReads);
    expect(f.requests.filter(([method]) => method === "resume").map(([, p]) => p.session_id)).toEqual(["chat"]);
  } finally { f.owner.dispose(); }
});

test("a lost connection keeps the open chat readable until it reopens", async () => {
  const f = fixture();
  try {
    f.owner.select(explicit);
    const ready = await phase(f.owner, "ready");
    f.set(null);
    expect(f.owner.getSnapshot()).toMatchObject({ phase: "offline", previous: { sessionId: "chat", canWrite: false } });
    expect((f.owner.getSnapshot() as { previous: { store: unknown } }).previous.store).toBe(ready.store);
    f.set(zeta().client);
    expect(f.owner.getSnapshot()).toMatchObject({ phase: "loading", previous: { sessionId: "chat", store: ready.store } });
    expect(await phase(f.owner, "ready")).toMatchObject({ sessionId: "chat", canWrite: true });
  } finally { f.owner.dispose(); }
});
