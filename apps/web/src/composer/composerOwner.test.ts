import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { createElement } from "react";
import { createRunStore } from "@fulcrum/core";
import type { ZetaClient } from "@fulcrum/zeta";
import type { ActiveChatSnapshot } from "../chat/activeChatOwner";
import type { Connection, ConnectionState } from "../zeta/connection";
import * as negotiation from "../zeta/connection";
import { createChatCreationOwner } from "./chatCreation";
import { MAYBE_SENT } from "./composer-machine";
import * as owner from "./composerOwner";
import { mountComposer } from "./composerOwner";
import { createCreateModeOwner } from "../pages/createMode";
const { cleanup, render } = await import("@testing-library/react");
const { ReadOnlyTranscript } = await import("../chat/ReadOnlyTranscript");

// happy-dom has no layout: give the virtual timeline's scroll box a viewport
const height = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get() { return this.matches('[data-part="timeline-scroll"]') ? 600 : height?.get?.call(this) ?? 0; } });
afterAll(() => { if (height) Object.defineProperty(HTMLElement.prototype, "clientHeight", height); else Reflect.deleteProperty(HTMLElement.prototype, "clientHeight"); });

let hello: ReturnType<typeof mockHello>;
const mockHello = () => spyOn(negotiation, "approvalHello").mockReturnValue({ enforceApprovals: false, defaultMode: "allow", persistentGrantsAllowed: true });
beforeEach(() => { hello = mockHello(); });
afterEach(() => { hello.mockRestore(); sessionStorage.clear(); cleanup(); });

/** `replies`: zeta's scripted answers per method, in order (an Error is thrown; a dropped status with `reason` also reaches the store) */
function fixture(pageId: string, { existing = false, failRegister = false, mappedElsewhere = false, existingMapping = false, opening = false, echo = false, shellToken = "", replies = {} as Record<string, unknown[]> } = {}) {
  const id = `session-${pageId}`;
  const store = createRunStore((flush) => flush());
  const ready = (sessionId = id): ActiveChatSnapshot => ({ phase: "ready", pageId, sessionId, store, access: "controller", canWrite: true,
    rebind: false, approvalMode: null, model: null, cwd: null, title: "new chat", autoTitle: "new chat", sent: false });
  let chat = existing ? ready() : opening ? { phase: "loading", slow: false, previous: null } as ActiveChatSnapshot : { phase: "empty", pageId } as ActiveChatSnapshot;
  const selections = new Set<() => void>(), sockets = new Set<() => void>();
  const subscribe = (listeners: Set<() => void>) => (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
  const activeChat = {
    getSnapshot: () => chat,
    subscribe: subscribe(selections),
    select(target: { pageKey: string; sessionId?: string | null } | null) {
      chat = target?.sessionId ? ready(target.sessionId) : { phase: "empty", pageId };
      for (const listener of [...selections]) listener();
    },
  };
  const rpc: [string, Record<string, unknown>][] = [];
  // every write in order: zeta requests by method, achilles writes as "POST <path>"
  const writes: string[] = [];
  let failSend = false;
  const client = { features: [], async request(method: string, params: Record<string, unknown>) {
    rpc.push([method, params]);
    writes.push(method);
    const scripted = replies[method]?.shift();
    if (scripted instanceof Error) throw scripted;
    if (scripted) {
      const { reason } = scripted as { reason?: string };
      if (reason) store.dispatch({ type: "delivery_status", delivery_id: String(params.delivery_id), method: "steer", status: "dropped", content: "", reason });
      // zeta echoes a steer it takes into the live transcript at once; it has no live event when it reads it later
      if (echo && method === "steer" && (scripted as { accepted?: boolean }).accepted) store.dispatch({ type: "user_message", text: String(params.text), mode: "steer", delivery_id: String(params.delivery_id) });
      return scripted;
    }
    if (method === "new_session") return { session: { session_id: id } };
    if (method === "session_settings") return { approval_mode: "allow" };
    if (method === "send") { if (failSend) throw new Error("socket closed"); return { accepted: true }; }
    if (method === "abort") return {};
    throw new Error(`unexpected ${method}`);
  } } as unknown as ZetaClient;
  let online: ZetaClient | null = client;
  let authority: "controller" | "observer" = "controller";
  const connection = {
    get client() { return online; },
    get state(): ConnectionState { return online ? { phase: "connected", authority } : { phase: "connecting", attempt: 1, lost: true }; },
    subscribe: subscribe(sockets),
  } as Connection;
  let mappingWrites = 0;
  let createMode = false;
  const registered: unknown[] = [];
  const request = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (init?.method && init.method !== "GET") writes.push(`${init.method} ${url}`);
    // `shellToken`: a restarted server, which refuses any other shell token and serves its new one in the app shell
    if (shellToken && url === "/") { writes.push("GET /"); return new Response(`<html><head><meta name="achilles-shell" content="${shellToken}"></head></html>`); }
    if (shellToken && (url === `/api/pages/${pageId}` || url.endsWith("/credential")) && new Headers(init?.headers).get("X-Achilles-Shell") !== shellToken) {
      writes.push(`refused ${url}`);
      return new Response("shell request required", { status: 403 });
    }
    if (url.endsWith("/create-mode")) { createMode = JSON.parse(String(init?.body)).enabled; return Response.json({ create_mode: createMode }); }
    if (url.endsWith("/credential")) return Response.json({ credential: "synthetic" });
    if (url.endsWith("/chats") && init?.method === "POST") {
      registered.push(JSON.parse(String(init.body)));
      if (failRegister) { failRegister = false; return new Response(null, { status: 503 }); }
      return new Response(null, { status: 201 });
    }
    if (url.endsWith("/session")) {
      mappingWrites++;
      expect(JSON.parse(String(init?.body)).expected_session_id).toBeNull();
      return mappedElsewhere ? Response.json({ session_id: "other-chat" }, { status: 409 }) : new Response(null, { status: 204 });
    }
    if (url === `/api/pages/${pageId}`) return Response.json({ id: pageId, route: "/", title: "Home", workspace: "/synthetic", zeta_session_id: existingMapping ? "other-chat" : null, create_mode: createMode });
    if (url.startsWith("/api/chats/") && init?.method === "PATCH") return new Response(null, { status: 204 });
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;
  const creation = createChatCreationOwner(localStorage, request);
  return { rpc, writes, registered, request, get createMode() { return createMode; }, id, store, selections, sockets, activeChat, creation, get mappingWrites() { return mappingWrites; },
    mount: (sessionId = existing ? id : null, purpose?: "page_build") => mountComposer(activeChat, { pageId, sessionId, purpose }, { connection, request, creation }),
    network(mode: "offline" | "observer" | "controller") {
      online = mode === "offline" ? null : client;
      authority = mode === "observer" ? "observer" : "controller";
      failSend = !online;
      for (const listener of [...sockets]) listener();
    },
    loseReply() { failSend = true; },
    /** a page load: a new creation owner over the same storage, and the new page's empty selection */
    reload(purpose?: "page_build") {
      activeChat.select({ pageKey: pageId });
      return mountComposer(activeChat, { pageId, sessionId: null, purpose }, { connection, request, creation: createChatCreationOwner(localStorage, request) });
    },
    /** the active chat changes to `next` (built from the ready chat this fixture opens) */
    chat(next: (ready: Extract<ActiveChatSnapshot, { phase: "ready" }>) => ActiveChatSnapshot) {
      chat = next(ready() as Extract<ActiveChatSnapshot, { phase: "ready" }>);
      for (const listener of [...selections]) listener();
    },
  };
}

test("without hello approval policy, first send creates no session", async () => {
  hello.mockReturnValue(null);
  const f = fixture("no-policy");
  const slot = f.mount();
  try {
    slot.delivery.edit("test prompt");
    await slot.delivery.submit();
    expect(f.rpc).toEqual([]);
    expect(slot.delivery.getModel().queue[0]).toMatchObject({ failed: expect.stringContaining("did not report the tool access default") });
  } finally { slot.dispose(); }
});

test("first send: a blank draft creates nothing; a register failure retains the row and retries the same session", async () => {
  const f = fixture("composer-create", { failRegister: true });
  const slot = f.mount();
  let attached: ReturnType<typeof f.mount> | undefined;
  try {
    slot.delivery.edit("   ");
    await slot.delivery.submit();
    expect(f.rpc).toEqual([]);
    slot.delivery.edit("first prompt");
    await slot.delivery.submit();
    expect(slot.delivery.getModel().queue).toMatchObject([{ text: "first prompt", failed: "could not save chat (503)" }]);
    expect(f.creation.status("composer-create").pending?.sessionId).toBe(f.id);
    await slot.delivery.retry(1);
    expect(f.rpc.map(([method]) => method)).toEqual(["new_session", "session_settings", "send"]);
    expect(f.rpc[2][1]).toMatchObject({ session_id: f.id, text: "first prompt" });
    attached = f.mount(f.id);
    expect(attached.delivery).toBe(slot.delivery);
    expect(attached.delivery.getModel().queue).toEqual([]);
  } finally { slot.dispose(); attached?.dispose(); }
  expect([f.selections.size, f.sockets.size]).toEqual([0, 0]);
});

test("a new chat after a server restart reads the new shell token once and opens", async () => {
  const f = fixture("composer-restart", { shellToken: "restarted-shell" });
  const slot = f.mount();
  try {
    slot.delivery.edit("first prompt");
    await slot.delivery.submit();
    expect(slot.delivery.getModel().queue).toEqual([]);
    expect(f.writes).toEqual(["refused /api/pages/composer-restart", "GET /", "new_session", "POST /api/pages/composer-restart/chats", "session_settings", "PUT /api/pages/composer-restart/session", "send", "PATCH /api/chats/session-composer-restart"]);
  } finally { slot.dispose(); }
});

test("a competing mapping never receives the new-chat prompt", async () => {
  const f = fixture("composer-mapping", { mappedElsewhere: true });
  const slot = f.mount();
  try {
    slot.delivery.edit("first prompt");
    await slot.delivery.submit();
    expect(f.activeChat.getSnapshot()).toMatchObject({ sessionId: "other-chat" });
    expect(f.rpc.map(([method]) => method)).toEqual(["new_session", "session_settings"]);
    expect(slot.delivery.getModel().queue).toMatchObject([{ text: "first prompt", failed: "another tab opened this page before the message was sent" }]);
    expect(localStorage.getItem("achilles:unsent:other-chat")).toBeNull();
  } finally { slot.dispose(); }
});

test("socket loss and observer reconnect do not resend; explicit retry keeps the same id", async () => {
  const f = fixture("composer-reconnect", { existing: true });
  const slot = f.mount();
  try {
    f.loseReply();
    slot.delivery.edit("send once");
    await slot.delivery.submit();
    const sentId = f.rpc[0][1].delivery_id;
    expect(slot.delivery.getModel().queue).toMatchObject([{ held: sentId, failed: MAYBE_SENT }]);
    f.network("offline");
    f.network("observer");
    expect(slot.delivery.getModel().state).toBe("read-only");
    await slot.delivery.stop();
    f.network("controller");
    expect(f.rpc).toHaveLength(1);
    await slot.delivery.retry(1);
    expect(f.rpc).toEqual([["send", f.rpc[0][1]], ["send", f.rpc[0][1]]]);
    expect(slot.delivery.getModel().queue).toEqual([]);
  } finally { slot.dispose(); }
});

test("an empty selection cannot replace an existing home mapping", async () => {
  const f = fixture("composer-occupied-mapping", { existingMapping: true });
  const slot = f.mount();
  try {
    slot.delivery.edit("first prompt");
    await slot.delivery.submit();
    expect(f.mappingWrites).toBe(0);
    expect(f.rpc.map(([method]) => method)).toEqual(["new_session", "session_settings", "send"]);
    expect(f.rpc[2][1]).toMatchObject({ session_id: f.id, text: "first prompt" });
  } finally { slot.dispose(); }
});

const zetaRefuses = (code: number) => Object.assign(new Error(`refused ${code}`), { code });
const accepted = { accepted: true };
const delivered = { status: "delivered" };
const queued = { status: "queued" };
/** `stop`: Stop, and zeta ends the turn; `again`: the user types the same text again and presses Enter */
type Step = "enter" | "open" | "fail" | "cancel" | "offline" | "controller" | "stop" | "again" | "queued";
// fail-first on d0f590ba: send -> -32004 -> steer -> -32005 stopped with "no turn is running" (the gate's queued note),
// and Enter while a new chat opened did nothing: the text stayed in the box and was never sent
/** `shown`: how often the transcript shows the message once it settles (in the composer, never both) */
test.each<[string, { existing?: boolean; opening?: boolean; running?: boolean; replies?: Record<string, unknown[]>; steps?: Step[]; methods: string[]; queue?: unknown[]; shown?: number }]>([
  ["success", { existing: true, methods: ["send"] }],
  ["a turn runs: steer", { existing: true, running: true, replies: { steer: [accepted], delivery_status: [delivered] }, methods: ["steer", "delivery_status"] }],
  ["steer, no turn runs: send", { existing: true, running: true, replies: { steer: [zetaRefuses(-32005)] }, methods: ["steer", "send"] }],
  ["send, a turn runs: steer", { existing: true, replies: { send: [zetaRefuses(-32004)], steer: [accepted], delivery_status: [delivered] }, methods: ["send", "steer", "delivery_status"] }],
  ["send, a turn runs: steer; it ended: send", { existing: true, replies: { send: [zetaRefuses(-32004)], steer: [zetaRefuses(-32005)] }, methods: ["send", "steer", "send"] }],
  ["a steer its turn ended unread (disconnect): one send", { existing: true, running: true, replies: { steer: [accepted], delivery_status: [{ status: "dropped", reason: "disconnect" }] }, methods: ["steer", "delivery_status", "send"], shown: 1 }],
  // fail-first on 2e2d0189: zeta read the steer at the next model step and sent no live event, so the transcript hid it until a reload
  ["a steer zeta reads mid-turn (no live event): the composer holds it, then the transcript shows it once", { existing: true, running: true,
    replies: { steer: [accepted], delivery_status: [queued, delivered] }, steps: ["enter", "queued"], methods: ["steer", "delivery_status", "delivery_status"], shown: 1 }],
  ["disconnect at send: maybe sent, never resent", { existing: true, replies: { send: [new Error("socket closed")] }, methods: ["send"], queue: [{ text: "hello", failed: MAYBE_SENT }] }],
  ["disconnect at the steer retry: maybe sent", { existing: true, replies: { send: [zetaRefuses(-32004)], steer: [new Error("socket closed")] }, methods: ["send", "steer"], queue: [{ text: "hello", failed: MAYBE_SENT }] }],
  ["disconnect at the steer's status: maybe sent", { existing: true, running: true, replies: { steer: [accepted], delivery_status: [new Error("socket closed")] }, methods: ["steer", "delivery_status"], queue: [{ text: "hello", failed: MAYBE_SENT }] }],
  ["Enter while the new chat opens: it waits, then sends once", { opening: true, steps: ["enter", "open"], methods: ["new_session", "session_settings", "send"] }],
  ["Enter while the new chat opens, then a disconnect: it waits for the reconnect", { opening: true, steps: ["enter", "offline", "controller", "open"], methods: ["new_session", "session_settings", "send"] }],
  ["Enter while the new chat opens, then the open fails: nothing sends, and the row can be cancelled", { opening: true, steps: ["enter", "fail", "cancel"], methods: [] }],
  ["duplicate Enter: one send", { existing: true, steps: ["enter", "enter"], methods: ["send"] }],
  // fail-first on 2f1c7bdf: the stopped steer became a "not sent" row and the next message only queued behind it
  ["Stop while a steer is pending: the steer goes, and the next message sends", { existing: true, running: true,
    replies: { steer: [accepted], delivery_status: [{ status: "dropped", reason: "abort" }] }, steps: ["enter", "stop", "again"], methods: ["steer", "abort", "delivery_status", "send"], shown: 1 }],
])("delivery: %s", async (_, { existing = false, opening = false, running = false, replies, steps = ["enter"], methods, queue = [], shown }) => {
  const f = fixture(`delivery-${existing}-${opening}`, { existing, opening, replies, echo: shown !== undefined });
  if (running) f.store.dispatch({ type: "turn_start" });
  const slot = f.mount();
  // the transcript renders as zeta's replies come in, as in the app: React flushes its updates itself, outside act()
  const actEnvironment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const wasAct = actEnvironment.IS_REACT_ACT_ENVIRONMENT;
  actEnvironment.IS_REACT_ACT_ENVIRONMENT = false;
  const rendered = () => new Promise((resolve) => setTimeout(resolve, 0));
  const ui = shown === undefined ? null : render(createElement("div", { style: { height: "600px", display: "flex" } }, createElement(ReadOnlyTranscript, { store: f.store, sessionId: f.id, cwd: null, delivery: slot.delivery })));
  const inTranscript = () => (ui?.container.textContent ?? "").split("hello").length - 1;
  try {
    slot.delivery.edit("hello");
    const sends: Promise<void>[] = [];
    for (const step of steps) {
      if (step === "queued") {
        // zeta holds the steer for its next model step: it is the composer's row only
        for (let tick = 0; tick < 20 && !f.rpc.some(([method]) => method === "delivery_status"); tick++) await new Promise((resolve) => setTimeout(resolve, 5));
        await rendered();
        expect(slot.delivery.getModel().queue.map((row) => row.text)).toEqual(["hello"]);
        expect(inTranscript()).toBe(0);
        continue;
      }
      if (step === "enter") sends.push(slot.delivery.submit());
      else if (step === "open") f.activeChat.select({ pageKey: `delivery-${existing}-${opening}` });
      else if (step === "fail") f.chat(() => ({ phase: "error", error: "page not found" }));
      else if (step === "cancel") slot.delivery.cancel(1);
      else if (step === "stop") { sends.push(slot.delivery.stop()); f.store.dispatch({ type: "turn_end" }); }
      else if (step === "again") { slot.delivery.edit("hello"); sends.push(slot.delivery.submit()); }
      else f.network(step);
    }
    await Promise.all(sends);
    for (let tick = 0; tick < 20 && slot.delivery.getModel().sending; tick++) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(f.rpc.map(([method]) => method)).toEqual(methods);
    // every request of one message carries its text, and the chat's model gets it exactly once
    expect(f.rpc.filter(([method]) => method === "send" || method === "steer").every(([, params]) => params.text === "hello")).toBe(true);
    expect(slot.delivery.getModel()).toMatchObject({ draft: "", queue });
    await rendered();
    if (shown !== undefined) expect(inTranscript()).toBe(shown);
  } finally { slot.dispose(); localStorage.clear(); f.store.dispose(); actEnvironment.IS_REACT_ACT_ENVIRONMENT = wasAct; }
});

type Snapshot = ActiveChatSnapshot;
type Ready = Extract<Snapshot, { phase: "ready" }>;

// fail-first: on d41ffaad an observer tab whose zeta connection dropped could overwrite the shared draft, its images, and its queue.
test("a page build turns create mode on before zeta makes its session, and two quick sends make one build chat", async () => {
  const f = fixture("build-once");
  const slot = f.mount(null, "page_build");
  try {
    slot.delivery.edit("a synthetic reading list");
    const first = slot.delivery.submit();
    slot.delivery.edit("make it dark");
    const second = slot.delivery.submit();
    await Promise.all([first, second, slot.delivery.submit()]);
    await Promise.resolve();
    // create mode first, so the session's first tool list has create_page; a build chat never maps the page's session
    expect(f.writes).toEqual(["POST /api/pages/build-once/create-mode", "new_session", "POST /api/pages/build-once/chats", "session_settings", "send", "PATCH /api/chats/session-build-once", "send", "PATCH /api/chats/session-build-once"]);
    expect(f.registered).toEqual([{ session_id: f.id, purpose: "page_build" }]);
    expect(f.mappingWrites).toBe(0);
    expect(f.rpc.filter(([method]) => method === "send").map(([, params]) => [params.session_id, params.text])).toEqual([[f.id, "a synthetic reading list"], [f.id, "make it dark"]]);
    expect(slot.delivery.getModel().queue).toEqual([]);
  } finally { slot.dispose(); }
});

test("a build whose chat was made but not saved keeps the prompt; only an explicit retry finishes it, in the same chat", async () => {
  const f = fixture("build-partial", { failRegister: true });
  const slot = f.mount(null, "page_build");
  try {
    slot.delivery.edit("a synthetic reading list");
    await slot.delivery.submit();
    expect(slot.delivery.getModel().queue).toMatchObject([{ text: "a synthetic reading list", failed: "could not save chat (503)" }]);
    expect(f.creation.status("build-partial", "page_build").pending).toMatchObject({ sessionId: f.id, purpose: "page_build", stage: "created" });
    await Promise.resolve();
    expect(f.createMode).toBe(true); // create mode is the page's setting: it stays on until the user turns it off
    // no automatic retry: nothing more goes out until the user asks
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(f.rpc.map(([method]) => method)).toEqual(["new_session"]);
    await slot.delivery.retry(1);
    expect(f.rpc.map(([method]) => method)).toEqual(["new_session", "session_settings", "send"]);
    expect(f.rpc[2][1]).toMatchObject({ session_id: f.id, text: "a synthetic reading list" });
    expect(f.registered).toEqual([{ session_id: f.id, purpose: "page_build" }, { session_id: f.id, purpose: "page_build" }]);
    expect(f.creation.status("build-partial", "page_build").pending).toBeNull();
    expect(f.createMode).toBe(true);
    expect(slot.delivery.getModel().queue).toEqual([]);
  } finally { slot.dispose(); }
});

test("a reload before the New page tab took its build chat resumes that chat: no second chat or page", async () => {
  const f = fixture("build-reload");
  const slot = f.mount(null, "page_build");
  let again: ReturnType<typeof f.mount> | undefined;
  try {
    slot.delivery.edit("a synthetic reading list");
    await slot.delivery.submit();
    // the page unloads before the tab became the build chat's tab; the reloaded New page is sent again
    slot.dispose();
    again = f.reload("page_build");
    again.delivery.edit("make it dark");
    await again.delivery.submit();
    expect(f.rpc.filter(([method]) => method === "new_session")).toHaveLength(1);
    expect(f.rpc.filter(([method]) => method === "send").map(([, params]) => params.session_id)).toEqual([f.id, f.id]);
    expect(f.registered).toHaveLength(1);
  } finally { slot.dispose(); again?.dispose(); }
});

test("New page turns create mode on once and leaves it on; the palette toggle turns it off", async () => {
  const f = fixture("build-mode");
  const build = f.mount(null, "page_build");
  let ordinary: ReturnType<typeof f.mount> | undefined;
  try {
    build.delivery.edit("a synthetic reading list");
    await build.delivery.submit();
    f.store.dispatch({ type: "run_end" }); // the build's turn ended: nothing turns create mode off
    build.dispose();
    ordinary = f.reload();
    ordinary.delivery.edit("an ordinary question");
    await ordinary.delivery.submit();
    expect(f.writes.filter((write) => write.endsWith("/create-mode"))).toHaveLength(1);
    expect(f.createMode).toBe(true);
    // the palette command (and Ctrl/Cmd+.) runs the create mode owner's toggle for home
    const mode = createCreateModeOwner({ fetcher: f.request });
    mode.select("build-mode");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mode.getSnapshot()).toMatchObject({ on: true, title: "Home" });
    await mode.toggle();
    expect(f.createMode).toBe(false);
    expect(mode.getSnapshot()).toMatchObject({ on: false, pending: false, error: null });
  } finally { build.dispose(); ordinary?.dispose(); }
});

test("composer access: one rule for the draft and for delivery, across control and connection changes", async () => {
  const f = fixture("composer-access", { existing: true });
  const slot = f.mount();
  try {
    // a controller tab with a draft, an image, and a maybe-sent row
    f.loseReply();
    slot.delivery.edit("held");
    await slot.delivery.submit();
    slot.delivery.edit("my draft");
    await slot.delivery.addImages([new File([new Uint8Array([137, 80, 78, 71])], "shot.png", { type: "image/png" })]);
    const kept = () => { const { draft, images, queue } = slot.delivery.getModel(); return JSON.stringify({ draft, images, queue }); };
    const before = kept();
    expect(slot.delivery.getModel()).toMatchObject({ draft: "my draft", images: [{ name: "shot.png" }], queue: [{ text: "held" }] });
    // another tab takes control, then this tab's connection drops
    f.network("observer");
    f.chat((chat) => ({ ...chat, access: "observer", canWrite: false }));
    f.network("offline");
    f.chat((chat) => ({ phase: "offline", previous: { ...chat, access: "observer", canWrite: false } }));
    const [held] = slot.delivery.getModel().queue;
    slot.delivery.edit("overwritten");
    slot.delivery.removeImage(0);
    await slot.delivery.addImages([new File([new Uint8Array([1])], "b.png", { type: "image/png" })]);
    await slot.delivery.retry(held!.id); slot.delivery.restore(held!.id); slot.delivery.cancel(held!.id); slot.delivery.cancel();
    await slot.delivery.submit(); await slot.delivery.stop();
    expect(kept()).toBe(before);
    expect(localStorage.getItem("achilles:draft:session-composer-access")).not.toBe("overwritten");
  } finally { slot.dispose(); }

  const target = { pageId: "p", sessionId: "s" };
  const store = createRunStore((flush) => flush());
  const chat = (access: Ready["access"], canWrite = access === "controller"): Ready => ({ phase: "ready", pageId: "p", sessionId: "s", store, access, canWrite,
    rebind: false, approvalMode: null, model: null, cwd: null, title: "t", autoTitle: "t", sent: false });
  const retained = (access: Ready["access"]) => ({ ...chat(access), canWrite: false });
  const controller: ConnectionState = { phase: "connected", authority: "controller" };
  const observer: ConnectionState = { phase: "connected", authority: "observer" };
  const down: ConnectionState[] = [
    { phase: "connecting", attempt: 1, lost: true },
    { phase: "dropped", attempt: 1, retryAt: 0, lost: true },
    { phase: "not_running", attempt: 1, retryAt: 0, lost: true },
  ];
  const rows: [string, ConnectionState, Snapshot, Partial<owner.ComposerAccess>, (typeof target | { pageId: string; sessionId: null })?][] = [
    ["connected controller", controller, chat("controller"), { draftWritable: true, deliveryWritable: true, reason: null }],
    ["connected observer", observer, chat("observer"), { draftWritable: false, deliveryWritable: false, reason: "observer" }],
    ["controlled elsewhere", controller, chat("controlled_elsewhere"), { draftWritable: false, deliveryWritable: false, reason: "controlled_elsewhere" }],
    ["new chat, connected controller", controller, { phase: "empty", pageId: "p" }, { draftWritable: true, deliveryWritable: true, reason: null }, { pageId: "p", sessionId: null }],
    ["new chat, offline", down[0]!, { phase: "offline", previous: null }, { draftWritable: false, deliveryWritable: false, reason: "unknown" }, { pageId: "p", sessionId: null }],
    ["new chat, opening: the draft takes typing, the send waits", controller, { phase: "loading", slow: false, previous: retained("controller") }, { draftWritable: true, deliveryWritable: false, reason: "chat" }, { pageId: "p", sessionId: null }],
    ["new chat, opening, observer", observer, { phase: "loading", slow: false, previous: null }, { draftWritable: false, deliveryWritable: false, reason: "observer" }, { pageId: "p", sessionId: null }],
    ["unknown access: the chat is opening", controller, { phase: "loading", slow: false, previous: null }, { draftWritable: false, deliveryWritable: false, reason: "unknown" }],
    ["unknown access: another chat is shown", controller, { ...chat("controller"), sessionId: "other" }, { draftWritable: false, deliveryWritable: false, reason: "unknown" }],
    ["another tab took control at reconnect", { phase: "controller_taken", attempt: 1, retryAt: 0, lost: true }, { phase: "offline", previous: retained("controller") }, { draftWritable: false, deliveryWritable: false }],
    ...down.flatMap((state): typeof rows => [
      [`${state.phase} controller`, state, { phase: "offline", previous: retained("controller") }, { draftWritable: true, deliveryWritable: false, reason: "connection" }],
      [`${state.phase} controller, reopening`, state, { phase: "loading", slow: false, previous: retained("controller") }, { draftWritable: true, deliveryWritable: false }],
      [`${state.phase} observer`, state, { phase: "offline", previous: retained("observer") }, { draftWritable: false, deliveryWritable: false, reason: "observer" }],
      [`${state.phase} controlled elsewhere`, state, { phase: "busy", reason: "turn", sessionId: "s", previous: retained("controlled_elsewhere") }, { draftWritable: false, deliveryWritable: false, reason: "controlled_elsewhere" }],
      [`${state.phase} unknown`, state, { phase: "offline", previous: null }, { draftWritable: false, deliveryWritable: false, reason: "unknown" }],
    ]),
  ];
  for (const [name, state, snapshot, expected, at = target] of rows) expect([name, owner.composerAccess(state, snapshot, at)]).toMatchObject([name, expected]);
});
