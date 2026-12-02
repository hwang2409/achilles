import { beforeEach, expect, test } from "bun:test";
import { act, renderHook } from "@testing-library/react";
import { createRunStore, type RunEvent } from "@fulcrum/core";
import type { ZetaClient } from "@fulcrum/zeta";
import type { Connection, ConnectionState } from "../zeta/connection";
import { holdAttached, readHeld, parkedRows } from "../zeta/parked";
import { teeRunEnds, TURN_END_RETRY_LIMIT } from "../zeta/turnEnd";
import { createActiveChatOwner, cutTitle, type ActiveChatSnapshot } from "./activeChatOwner";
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
    replayRevision: () => 1,
  };
  return { client: fake as unknown as ZetaClient, requests, releases, events, methods: () => requests.map(([method]) => method) };
}

function connection(client: ZetaClient, authority: "observer" | "controller" = "controller") {
  let state: ConnectionState = { phase: "connected", authority };
  let socket: ZetaClient | null = client;
  const listeners = new Set<() => void>();
  const conn = {
    get state() { return state; }, get client() { return socket; },
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  } as Connection;
  return { conn, listeners, set(next: ZetaClient | null, role = authority) {
    socket = next;
    state = next ? { phase: "connected", authority: role } : { phase: "connecting", attempt: 1, lost: true };
    for (const listener of [...listeners]) listener();
  } };
}

function server({ home = null, rows = [row("chat")], mode = "allow" }: { home?: string | null; rows?: Array<ReturnType<typeof row> & { titled_by_user?: boolean; first_title?: string }>; mode?: string } = {}) {
  const urls: string[] = [];
  const writes: string[] = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    urls.push(url);
    if (init?.method && init.method !== "GET") writes.push(`${init.method} ${url}`);
    if (url.endsWith("/credential")) return Response.json({ credential: "synthetic-page" });
    if (url.startsWith("/api/pages/")) return Response.json({ id: url.split("/").at(-1), zeta_session_id: url === "/api/pages/home" ? home : null, workspace: "/tmp", approval_mode: mode });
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

function fixture(options: { rpc?: Parameters<typeof zeta>[0]; features?: string[]; role?: "observer" | "controller"; server?: ReturnType<typeof server>; clock?: ManualClock } = {}) {
  const runtime = zeta(options.rpc, options.features);
  const live = connection(runtime.client, options.role);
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
  const f = fixture({ role: access === "observer" ? "observer" : "controller", server: server({ mode: "ask" }), rpc(method, params) {
    // Refusal naming another session skips the reload grace retries.
    if (method === "resume") throw refusal("session_controlled", "other");
    if (method === "session_settings" && params.session_id !== "chat") throw new Error("unscoped setting read");
    return DEFAULT;
  } });
  try {
    f.owner.select(explicit);
    expect(await phase(f.owner, "ready")).toMatchObject({ sessionId: "chat", canWrite: false, access, settingsUnknown: access !== "observer", model: access === "observer" ? "offline" : null, approvalMode: "ask" });
    f.owner.recordLastState("chat", "running");
    expect(f.writes).toEqual([]);
    expect(f.methods()).toEqual(access === "observer" ? ["session_history_and_subscribe", "status", "session_settings"] : ["resume", "session_history_and_subscribe", "status"]);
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

test("a deferred rebind and forced ask mode wait for idle, including bounded server-busy retries", async () => {
  const clock = new ManualClock();
  let idleNow = false;
  let permitResume = false;
  let mode = "allow";
  const f = fixture({ features: [], server: server({ mode: "ask" }), clock, rpc(method, params) {
    const status = { ...idle, state: idleNow ? "idle" : "running", session: { session_id: "chat" } };
    if (method === "status") return status;
    if (method === "session_history_and_subscribe") return joined(status);
    if (method === "session_settings") return { model: "offline", approval_mode: mode };
    if (method === "resume" && !permitResume) throw turnRunning;
    if (method === "set_settings") { mode = params.approval_mode!; return { model: "offline", approval_mode: mode }; }
    return DEFAULT;
  } });
  let frame!: (text: string) => void;
  const transport = teeRunEnds({ onMessage(fn) { frame = fn; }, send() {}, close() {} }, () => f.client);
  transport.onMessage(() => {});
  const end = () => frame(JSON.stringify({ method: "event", params: { event: "agent_end", session_id: "chat", data: {} } }));
  try {
    f.owner.select(explicit);
    expect(await phase(f.owner, "ready")).toMatchObject({ rebind: true, pendingApprovalMode: "ask", canWrite: false });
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
    expect(mode).toBe("allow");
    permitResume = true;
    end();
    await until(() => { const state = f.owner.getSnapshot(); return state.phase === "ready" && state.canWrite; });
    expect(f.owner.getSnapshot()).toMatchObject({ rebind: false, pendingApprovalMode: null, approvalMode: "ask", canWrite: true });
    expect(f.requests.filter(([method]) => method === "set_settings")).toEqual([["set_settings", expect.objectContaining({ approval_mode: "ask" })]]);
  } finally { transport.close(); f.owner.dispose(); }
});

type TurnPhase = "idle" | "setup" | "running" | "finishing";
type Row = {
  name: string;
  phase: TurnPhase;
  // zeta 461b9490 reports idle during a woken turn's setup; f858c5c1 reports running
  setupStatus?: "idle" | "running";
  resumeAttach?: boolean;
  drive: (zeta: TurnZeta) => Promise<void>;
  sets: number; // set_settings requests zeta answered with the change applied
  refused?: number; // set_settings requests zeta refused with -32004
};
type TurnZeta = ReturnType<typeof turnZeta>;
const TURN_RUNNING_ERROR = () => turnRunning;

function turnZeta(row: Row) {
  const state = { phase: row.phase, mode: "allow", sets: 0, refused: 0, refuseNext: 0, beforeJoin: null as null | (() => void) };
  const running = () => state.phase === "running" || (state.phase === "setup" && (row.setupStatus ?? "running") === "running");
  const status = () => ({ session: { session_id: "chat" }, state: running() ? "running" : "idle", pending_approvals: [] });
  const make = () => ({
    features: ["session_mcp_bindings", "session_replay_seq", ...(row.resumeAttach === false ? [] : ["resume_attach"])],
    request: async (method: string, params?: { session_id?: string; approval_mode?: string }) => {
      if (method === "status") return status();
      if (method === "resume") {
        if (state.phase !== "idle" && row.resumeAttach === false) throw TURN_RUNNING_ERROR();
        return { session: { session_id: "chat", name: null }, attached: state.phase === "idle" ? null : "live_turn" };
      }
      if (method === "session_settings") return { model: "offline", approval_mode: state.mode };
      if (method === "set_settings") {
        if (state.phase !== "idle" || state.refuseNext > 0) { state.refuseNext = Math.max(0, state.refuseNext - 1); state.refused += 1; throw TURN_RUNNING_ERROR(); }
        state.sets += 1; state.mode = params!.approval_mode!;
        return { model: "offline", approval_mode: state.mode };
      }
      if (method === "session_history_and_subscribe") { state.beforeJoin?.(); state.beforeJoin = null; return { messages: [], next_before: null, history_validator: { end: 0, entry_id: null, repair_generation: null }, status: status() }; }
      throw new Error(`unexpected ${method}`);
    },
    replay: async (_id: string, refresh: () => Promise<unknown[]>) => { await refresh(); return { store: { getState: () => ({ outline: [] }), resync() {} }, release() {} }; },
    replayRevision: () => 1,
    finishReplay: () => true,
  });
  let client = make();
  return {
    state,
    get client() { return client; },
    reconnect() { client = make(); return client; },
    /** zeta's event frames for this chat, as they arrive on the socket */
    async frames(...events: string[]) {
      let deliver = (_text: string) => {};
      teeRunEnds({ send() {}, close() {}, onMessage: (callback) => { deliver = callback; } }, () => client).onMessage(() => {});
      for (const event of events) await act(async () => { deliver(JSON.stringify({ jsonrpc: "2.0", method: "event", params: { event, session_id: "chat" } })); });
    },
    /** the turn ends: zeta is idle, then sends turn_end and agent_end */
    async end() { state.phase = "idle"; await this.frames("turn_end", "agent_end"); },
  };
}

const turnEndRows: Row[] = [
  { name: "normal turn end (reload during a turn, zeta without resume_attach: rebind, then the mode)", phase: "running", resumeAttach: false, sets: 1, drive: async (zeta) => { await zeta.frames("turn_start"); await zeta.end(); } },
  { name: "turn end after a reload attached to the live turn", phase: "running", sets: 1, drive: (zeta) => zeta.end() },
  { name: "woken turn joined during its setup (status running), then it runs and ends", phase: "setup", sets: 1, drive: async (zeta) => { zeta.state.phase = "running"; await zeta.frames("agent_start", "turn_start"); await zeta.end(); } },
  { name: "-32004 during the woken turn's setup (status idle), then applied at the turn end", phase: "setup", setupStatus: "idle", sets: 1, refused: 2, drive: async (zeta) => { zeta.state.phase = "running"; await zeta.frames("agent_start", "turn_start", "tool_start", "tool_end", "turn_start"); await zeta.end(); } },
  { name: "turn already ended before the attach (attached null)", phase: "idle", sets: 1, drive: async () => {} },
  { name: "agent_end before the owner exists (the turn ends while the page loads its history)", phase: "running", sets: 1, drive: async () => {} },
  { name: "disconnect mid-turn, then reattach while it still runs", phase: "running", sets: 1, drive: async () => {} },
  { name: "duplicate turn_end and agent_end apply the mode once", phase: "running", sets: 1, drive: async (zeta) => { await zeta.end(); await zeta.frames("turn_end", "agent_end", "agent_end"); } },
  // an agent_end only wakes the owner; zeta decides: during the setup it refuses (one more refusal), the mode stays pending
  { name: "a replayed agent_end of an older turn during the setup does not settle early", phase: "setup", setupStatus: "idle", sets: 1, refused: 3, drive: async (zeta) => { await zeta.frames("agent_end"); zeta.state.phase = "running"; await zeta.frames("agent_start", "turn_start"); await zeta.end(); } },
  { name: "the settle is refused with -32004 once after the turn end, then retried", phase: "running", sets: 1, refused: 1, drive: async (zeta) => { zeta.state.refuseNext = 1; await zeta.end(); } },
];

test.each(turnEndRows)("a pending ask mode is applied when the turn ends: $name", async (row) => {
  const zeta = turnZeta(row);
  if (row.name.startsWith("agent_end before the owner")) zeta.state.beforeJoin = () => { zeta.state.phase = "idle"; void zeta.frames("turn_end", "agent_end"); };
  const clock = new ManualClock();
  const live = connection(zeta.client as unknown as ZetaClient);
  const owner = createActiveChatOwner(live.conn, { clock, fetcher: server({ mode: "ask" }).fetcher });
  try {
    await act(async () => { owner.select(explicit); await phase(owner, "ready"); });
    if (row.name.startsWith("disconnect")) {
      live.set(null);
      expect(owner.getSnapshot().phase).toBe("offline");
      live.set(zeta.reconnect() as unknown as ZetaClient);
      await phase(owner, "ready");
      await zeta.end();
    }
    await row.drive(zeta);
    for (let tick = 0; tick < 3; tick += 1) await act(async () => { clock.advance(300); });
    await until(() => { const state = owner.getSnapshot(); return state.phase === "ready" && state.approvalMode === "ask"; });
    expect(owner.getSnapshot()).toMatchObject({ phase: "ready", approvalMode: "ask", pendingApprovalMode: null });
    expect({ sets: zeta.state.sets, refused: zeta.state.refused }).toEqual({ sets: row.sets, refused: row.refused ?? 0 });
  } finally { owner.dispose(); }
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
