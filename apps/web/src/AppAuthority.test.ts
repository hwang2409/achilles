import "./test-dom";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { act, createElement } from "react";
import { readdirSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";
import type { RenderResult } from "@testing-library/react";

import { isMac } from "./keyboard";
import { draftStore } from "./draftStore";
import { getSettings, SETTINGS_KEY, updateSettings } from "./settings";
import { READ_ONLY_REASON, WRITE_SURFACES, type WriteSurfaceId } from "./writeSurfaces";
import { controlledRetry } from "./zeta/session";
import { forgetRowWrites } from "./zeta/rowState";
import { createPendingReviews, PendingReviewsProvider, reviewKey } from "./surface/pendingReviews";

const { fireEvent, render, waitFor, within } = await import("@testing-library/react");
// each test is a fresh tab: no chats held from an earlier test for the reload reclaim to take back
beforeEach(() => { sessionStorage.clear(); });

const chat = { session_id: "session", page_id: "page", page_route: "/", title: "Fixture chat", message_sent: true, titled_by_user: true, last_state: "idle", updated_at: "2026-01-01" };
const page = { id: "page", route: "/", title: "Fixture page", zeta_session_id: null, workspace: "/fixture", create_mode: false };
const reads = new Set(["hello", "status", "session_settings", "session_history_and_subscribe", "session_history", "unsubscribe", "delivery_status", "account_list", "login_status", "skill_catalog", "skill_read", "home_settings_get", "state_settings", "mcp_server_list", "mcp_auth_status", "agent_run_catalog", "list_sessions", "state_sessions", "state_session", "state_projects", "session_tree", "run_work_list", "telemetry_overview", "telemetry_status", "telemetry_sessions", "telemetry_models", "telemetry_tools", "telemetry_errors"]);
const pendingRecord = JSON.stringify([{ sessionId: "session", pageId: "page", mode: "allow", stage: "created" }]);
type Authority = "observer" | "controller";
// `path`: the route to open (default the chats route).
// `slot`: like zeta, one controller at a time across every socket (a second controller hello gets -32001); `roles`
// records each hello role.
// `freed`: set it to let later controller hellos of an "observer" app through (a slot frees up after load).
type Options = { offline?: boolean; vim?: boolean; freed?: { current: boolean }; path?: string; sockets?: EventTarget[]; slot?: boolean; roles?: string[]; browserPreference?: keyof ReturnType<typeof getSettings>; unsent?: boolean; unsentNew?: boolean; pending?: boolean; attached?: boolean; extraChat?: typeof chat; page?: Record<string, unknown>; tool?: object; chat?: object; joined?: object; rpc?: Record<string, (params: Record<string, unknown>, requests: readonly string[]) => object | Promise<object>>; http?: (path: string, method: string) => Response | undefined };

// `reload`: what a browser reload does to this tab: the app and everything it holds in memory start again
async function withApp(authority: Authority, options: Options, check: (app: RenderResult, writes: string[], requests: string[], emit: (event: object) => void, reload: () => Promise<RenderResult>) => Promise<void>) {
  options.roles?.splice(0);
  // each app is a fresh tab
  forgetRowWrites();
  const writes: string[] = [];
  const requests: string[] = [];
  // Happy DOM has no layout; give the real virtual timeline a viewport.
  const height = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
  Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get() { return this.matches('[data-part="timeline-scroll"]') ? 600 : height?.get?.call(this) ?? 0; } });
  const originalFetch = globalThis.fetch;
  const OriginalSocket = globalThis.WebSocket;
  const oldSettings = getSettings();
  const keys = [SETTINGS_KEY, pendingKey, "achilles-pending-create-modes", "achilles-unregistered-chats", "achilles:unsent:session", "achilles:unsent:new:page", "achilles:branch-order:session"];
  const oldStorage = keys.map((key) => localStorage.getItem(key));
  keys.forEach((key) => localStorage.removeItem(key));
  if (options.pending) localStorage.setItem(pendingKey, pendingRecord);
  if (options.unsent) localStorage.setItem("achilles:unsent:session", JSON.stringify({ rows: [{ text: "please retry", failed: "not sent" }] }));
  if (options.unsentNew) localStorage.setItem("achilles:unsent:new:page", JSON.stringify({ rows: [{ text: "fixture kept message", failed: "not sent" }] }));
  for (const id of ["session", "new:page"]) draftStore.set(id, "");
  const url = location.href;
  const status = { session: { session_id: "session" }, state: "idle" };
  const chats = options.chat ? [options.chat] : options.attached ? [chat] : [];
  if (options.extraChat) chats.push(options.extraChat);
  let app: RenderResult | undefined;
  let socket: Socket;
  const reply = (target: EventTarget, event: object) => target.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(event) }));
  const emit = (event: object) => reply(socket, event);
  const controllers = new Set<Socket>();
  class Socket extends EventTarget {
    role?: string;
    constructor() { super(); socket = this; options.sockets?.push(this); queueMicrotask(() => this.dispatchEvent(new Event("open"))); }
    close() { controllers.delete(this); this.dispatchEvent(new Event("close")); }
    send(raw: string) {
      const { id, method, params } = JSON.parse(raw);
      requests.push(method);
      if (!reads.has(method)) writes.push(method);
      if (method === "hello") { this.role = params.role; options.roles?.push(params.role); }
      if (method === "child_run_spawn" || method === "child_run_cancel") expect(this.role).toBe("controller");
      const taken = options.slot && method === "hello" && params.role === "controller" && [...controllers].some((other) => other !== this);
      if (options.slot && method === "hello" && params.role === "controller" && !taken) controllers.add(this);
      const custom = taken ? { error: { code: -32001, message: "controller occupied" } } : options.rpc?.[method]?.(params, requests);
      const response = method === "hello" && authority === "observer" && params.role === "controller" && !options.freed?.current
        ? { error: { code: -32001, message: "controller occupied" } }
        : custom ?? { result: ({
          hello: { protocol_version: "1.2", capabilities: { features: params.features } },
          new_session: { session: { session_id: "session" } },
          resume: { session: { session_id: "session" } },
          session_settings: { approval_mode: "allow" }, status,
          send: { accepted: true }, steer: { accepted: true }, delivery_status: { status: "delivered" },
          session_history_and_subscribe: { messages: [], next_before: null, status, ...options.joined },
        } as Record<string, unknown>)[method] ?? {} };
      void Promise.resolve(response).then((result) => reply(this, { jsonrpc: "2.0", id, ...result }));
    }
  }
  try {
    globalThis.WebSocket = Socket as unknown as typeof WebSocket;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      const method = init?.method ?? "GET";
      requests.push(`${method} ${path}`);
      if (method !== "GET") writes.push(`${method} ${path}${init?.body ? ` ${String(init.body)}` : ""}`);
      if (options.offline && path === "/api/zeta/discovery") return new Response("zeta is not running", { status: 503 });
      return options.http?.(path, method) ?? Response.json(path === "/api/zeta/discovery"
        ? { url: "ws://fixture.invalid", controller_token: "fixture-c", observer_token: "fixture-o", origins: [location.origin] }
        : path.startsWith("/api/chats?") ? { chats, next: null, approval_count: options.chat ? 1 : 0 }
        : path.startsWith("/api/pages?") ? { pages: [], next: null }
        : path.endsWith("/credential") ? { credential: "fixture" }
        : path.endsWith("/tools") ? { tools: options.tool ? [options.tool] : [] }
        : path.includes("/records/") ? [] : { ...page, ...options.page });
    }) as typeof fetch;
    (window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM.setURL(`http://fixture.invalid${options.path ?? "/"}${options.attached ? "?chat=session" : ""}`);
    updateSettings({ vim: options.vim ?? false, size: 14 });
    const { SurfaceRouter } = await import("./surface/SurfaceRouter");
    // each tab holds its own reviews
    const tab = () => createElement(PendingReviewsProvider, { value: tabReviews = createPendingReviews() }, createElement(SurfaceRouter));
    app = render(tab());
    await act(async () => {});
    // an observer connects after a refused controller hello: give that fallback a few turns to land
    for (let turn = 0; turn < 20 && authority === "observer" && !app.container.querySelector(".observer-banner"); turn++) await act(async () => {});
    const banner = app.container.querySelector(".observer-banner");
    if (authority === "observer") {
      expect(banner?.textContent).toContain("this tab is read-only and shows updates. close another zeta tab, then take control.");
      expect(banner?.getAttribute("hidden")).toBeNull();
    } else {
      expect(banner === null, "a controller tab showed the observer banner").toBe(true);
      if (!options.offline) expect(requests).toContain("hello");
    }
    await check(app, writes, requests, emit, async () => {
      app!.unmount();
      app = render(tab());
      await act(async () => {});
      return app;
    });
    if (authority === "observer") {
      expect(writes).toEqual([]);
      const expected = { ...oldSettings, vim: false, size: 14 };
      if (options.browserPreference) Object.assign(expected, { [options.browserPreference]: getSettings()[options.browserPreference] });
      expect(JSON.parse(localStorage.getItem(SETTINGS_KEY)!)).toEqual(expected);
    }
  } finally {
    app?.unmount();
    if (height) Object.defineProperty(HTMLElement.prototype, "clientHeight", height);
    else Reflect.deleteProperty(HTMLElement.prototype, "clientHeight");
    globalThis.fetch = originalFetch;
    globalThis.WebSocket = OriginalSocket;
    updateSettings(oldSettings);
    keys.forEach((key, index) => {
      const value = oldStorage[index];
      if (value === null) localStorage.removeItem(key);
      else localStorage.setItem(key, value);
    });
    (window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM.setURL(url);
  }
}

const click = (element: Element) => act(async () => { fireEvent.click(element); });
const select = (app: RenderResult, selector: string) => {
  const element = app.container.querySelector<HTMLElement>(selector);
  expect(element, selector).not.toBeNull();
  return element!;
};

const sessionDetail = (metadata: object = {}): Options => ({
  path: "/sessions/session",
  rpc: { status: () => ({ result: { session: null, state: "idle" } }), list_sessions: () => ({ result: { sessions: [{ session_id: "session", name: "Fixture session", project_id: "other-project", parent_session_id: null, in_use: false, ...metadata }], next_offset: null } }) },
});

type Row = { kind: "visible" | "command" | "passive" | "local-only"; absent?: true; options?: Options; setup?: () => () => void; check: (app: RenderResult, authority: Authority, writes: string[], requests: string[], emit: (event: object) => void) => Promise<void> };
// the review store of the tab rendered last
let tabReviews = createPendingReviews();
const tag = (id: WriteSurfaceId) => `[data-write-surface="${id}"]`;
const disabled = (element: HTMLElement) => element.matches(":disabled") || element.getAttribute("aria-disabled") === "true";
const didWrite = (writes: string[], prefix: string) => expect(writes.some((write) => write.startsWith(prefix)), `${prefix}; got ${JSON.stringify(writes)}`).toBe(true);
const button = (selector: string, write: string, options?: Options): Row => ({ kind: "visible", options, check: async (app, authority, writes) => {
  const control = select(app, selector);
  expect(disabled(control)).toBe(authority === "observer");
  await click(control);
  if (authority === "controller") didWrite(writes, write);
} });
// the display settings sit inline on the Settings place's General page; only the new chat default and reset lock for an observer
const setting = (id: WriteSurfaceId, key: keyof ReturnType<typeof getSettings>, child = "", locksApprovalDefault = false): Row => ({ kind: "visible", options: { path: "/settings", browserPreference: locksApprovalDefault ? undefined : key }, check: async (app, authority, writes) => {
  const control = select(app, tag(id) + child);
  const before = getSettings()[key];
  const storageBefore = localStorage.getItem(SETTINGS_KEY);
  const locked = locksApprovalDefault && authority === "observer";
  expect(WRITE_SURFACES.find((row) => row.id === id)?.observer).toBe(locksApprovalDefault ? undefined : "browser-only");
  expect(WRITE_SURFACES.find((row) => row.id === id)?.channel).toBe(locksApprovalDefault ? "storage-and-shared-default" : "storage");
  expect(disabled(control)).toBe(locked);
  await click(control);
  if (locked) {
    expect(getSettings()[key]).toBe(before);
    expect(localStorage.getItem(SETTINGS_KEY)).toBe(storageBefore);
    expect(app.getAllByText("Only a tab that controls zeta can change this.").length).toBeGreaterThan(0);
  } else {
    expect(getSettings()[key]).not.toBe(before);
    expect(JSON.parse(localStorage.getItem(SETTINGS_KEY)!)[key]).toBe(getSettings()[key]);
  }
  expect(writes).toEqual([]);
} });
// the browser's notification permission, answered "granted" on the first ask; the tab leader lock is never granted
// installed before the app renders: the switch reads the browser's support when it renders, on the page
const withNotifications = (row: Row): Row => {
  let asks: string[] = [];
  return { ...row, setup: () => {
    asks = [];
    class FakeNotification { static permission: NotificationPermission = "default"; static async requestPermission() { asks.push("ask"); FakeNotification.permission = "granted"; return FakeNotification.permission; } }
    const hadLocks = Boolean(navigator.locks);
    Object.assign(globalThis, { Notification: FakeNotification });
    if (!hadLocks) Object.defineProperty(navigator, "locks", { configurable: true, value: { request: () => new Promise(() => {}) } });
    return () => {
      Reflect.deleteProperty(globalThis, "Notification");
      if (!hadLocks) Reflect.deleteProperty(navigator, "locks");
    };
  }, check: async (...args) => {
    await row.check(...args);
    expect(asks).toEqual(["ask"]);
  } };
};
const change = (element: HTMLElement, value: string) => act(async () => {
  fireEvent.change(element, { target: { value } });
  fireEvent.input(element, { target: { value } });
});
const keydown = (element: Element | Window, key: string, modifiers = {}) => act(async () => { fireEvent.keyDown(element, { key, ...modifiers }); });
const composer = (action: "send" | "steer" | "abort", options: Options = { attached: true }): Row => ({ kind: "visible", absent: true, options, check: async (app, authority, writes) => {
  const field = app.container.querySelector<HTMLElement>('[data-part="composer-field"] textarea');
  if (authority === "controller" && action !== "abort") await change(field!, "fixture prompt");
  const control = app.container.querySelector<HTMLElement>(`button${tag(`composer.${action}`)}`);
  if (authority === "observer") {
    expect(Boolean(control)).toBe(false);
    expect(select(app, '[data-part="composer"] textarea').getAttribute("placeholder")).toBe("read-only");
    await keydown(field ?? select(app, '[data-part="composer"]'), "Enter");
  } else {
    expect(Boolean(control) && !disabled(control!), `${action}: ${field?.outerHTML}; ${control?.outerHTML}`).toBe(true);
    if (action === "abort") await click(control!);
    else await act(async () => { fireEvent.submit(control!.closest("form")!); });
    didWrite(writes, action);
  }
} });
const running = { attached: true, joined: { status: { state: "running", session: { session_id: "session" } } } };
const insert = { description: "Add a book", name: "add_book", operation: "insert", collection: "books", input_schema: { type: "object", properties: { title: { type: "string" } }, required: ["title"] } };
// a page with a surface docks its chat; the no-revision notice is a surface without an iframe
const docked: Options = { tool: insert, page: { unsupported_format: "this page has no compiled revision" }, attached: true };
const dockedWrite = (id: WriteSurfaceId, write: string, options = docked): Row => ({ kind: "visible", options, check: async (app, authority, writes) => {
  const control = select(app, tag(id));
  expect(disabled(control)).toBe(authority === "observer");
  if (authority === "observer") {
    const description = select(app, `#${CSS.escape(control.getAttribute("aria-describedby")!)}`);
    expect(description.textContent).toContain("read-only");
  }
  await click(control);
  if (authority === "controller") {
    didWrite(writes, write);
  }
} });
const userMessage = { id: "message", role: "user", content: [{ type: "text", text: "Fixture history title" }] };

test("replay stream end is not a chat transcript row", async () => {
  const reply = { id: "reply", role: "assistant", content: [{ type: "text", text: "Fixture final reply" }] };
  await withApp("controller", { attached: true, joined: { messages: [userMessage, reply] } }, async (app, _writes, _requests, emit) => {
    await app.findByText("Fixture final reply", {}, { timeout: 10_000 });
    const event = (name: string, fields = {}) => emit({ jsonrpc: "2.0", method: "event", params: { event: name, session_id: "session", ...fields } });
    await act(async () => {
      event("replay_stream_ended", { stream_id: "fixture-stream", reason: "rejoined" });
      event("fixture_future_event");
    });
    const nextRow = await app.findByText("fixture_future_event", {}, { timeout: 10_000 });
    const transcript = nextRow.closest(".transcript");
    expect(transcript).not.toBeNull();
    expect(transcript?.textContent).not.toContain("replay_stream_ended");
  });
}, 25_000);
const pendingKey = "achilles-pending-chats";
const sha256 = async (text: string) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
// The skills route with library_read_v1, and library_write_v1 + skill_write when `writes` (each part can be withheld).
// Like zeta, hello lists a controller-write method only to a controller.
const library = (writes: boolean, feature = writes, method = writes): Options => ({ path: "/skills", rpc: {
  hello: (params) => ({ result: { protocol_version: "1.2", capabilities: {
    features: (params.features as string[]).filter((name) => name !== "library_write_v1" || feature),
    requests: ["skill_catalog", "skill_read", ...(method && params.role === "controller" ? ["skill_write"] : [])],
  } } }),
  skill_catalog: () => ({ result: { revision: "r", data: { items: [] } } }),
  skill_write: async (params) => ({ result: { revision: await sha256((params.mutation as { document: string }).document), data: { name: params.name, scope: params.scope, redacted: false } } }),
} });
const fixtureFile = "---\nname: fixture-skill\ndescription: synthetic skill\n---\nbody\n";
const libraryFile: Options = { ...library(true), rpc: { ...library(true).rpc,
  skill_catalog: () => ({ result: { revision: "r", data: { items: [{ name: "fixture-skill", description: "synthetic skill", keywords: [], source: "home", scope: "home", editable: true, diagnostics: [] }] } } }),
  skill_read: async () => ({ result: { revision: await sha256(fixtureFile), data: { name: "fixture-skill", frontmatter: {}, body: "body\n", source: "home", editable: true, redacted: false, document: fixtureFile } } }),
} };
// zeta has no telemetry database yet (nothing recorded): the Telemetry page reads report "off"
const telemetryOff = () => ({ error: { code: -32000, message: "telemetry is off", data: { code: "telemetry_off" } } });
const homeSettings: Options = { path: "/settings/telemetry", rpc: {
  telemetry_overview: telemetryOff,
  hello: (params) => ({ result: { protocol_version: "1.2", capabilities: { features: params.features, requests: params.role === "controller" ? ["home_settings_get", "home_settings_update"] : ["home_settings_get"] } } }),
  // a read after the update sees it: the borrow reconnects, and each new socket reads again
  home_settings_get: (_params, requests) => ({ result: { revision: `sha256:${(requests.includes("home_settings_update") ? "b" : "a").repeat(64)}`, settings: { telemetry: requests.includes("home_settings_update") ? { enabled: true, source: "builtin", editable: true } : { enabled: false, source: "off", editable: true } }, settings_malformed: false } }),
  home_settings_update: () => ({ result: { revision: `sha256:${"b".repeat(64)}`, settings: { telemetry: { enabled: true, source: "builtin", editable: true } }, restart: { serve: true, sessions: [], complete: true } } }),
} };
const blockedCreation = (path: string, method: string) => path === "/api/pages/page/chats" && method === "POST" ? new Response(null, { status: 503 }) : undefined;
const creationAction = (action: "retry" | "discard"): Row => ({ kind: "visible", absent: true, options: { pending: true, http: blockedCreation }, check: async (app, authority, writes, requests) => {
  const id = `create.${action}` as const;
  const control = app.container.querySelector<HTMLElement>(tag(id));
  if (authority === "observer") {
    expect(writes).toEqual([]);
    expect(Boolean(control)).toBe(false);
    expect(localStorage.getItem(pendingKey)).toBe(pendingRecord);
    await keydown(select(app, '[data-part="composer"]'), "Enter");
  } else {
    expect(Boolean(control) && !disabled(control!)).toBe(true);
    const postCount = writes.length;
    const attachmentCount = requests.filter((request) => request === "GET /api/pages/home").length;
    await click(control!);
    if (action === "retry") {
      expect(postCount).toBe(1);
      didWrite(writes.slice(postCount), "POST /api/pages/page/chats");
    } else {
      // start over drops the page's create, but the session zeta made still gets its chat row (here the server refuses it, so it stays owed)
      expect(writes.slice(postCount)).toEqual(['POST /api/pages/page/chats {"session_id":"session"}']);
      expect(JSON.parse(localStorage.getItem("achilles-unregistered-chats")!)).toEqual([{ sessionId: "session", pageId: "page" }]);
      expect(requests.filter((request) => request === "GET /api/pages/home")).toHaveLength(attachmentCount + 1);
      expect(localStorage.getItem(pendingKey)).toBeNull();
    }
  }
} });
const approval = (action: "approve" | "deny"): Row => button(`[data-part="approval"] button[data-action="${action}"]`, action, { attached: true, joined: { status: { state: "tool", session: { session_id: "session" }, pending_approvals: [{ request_id: "waiting", delegated: false, tool_call: { id: "tool", name: "fixture", arguments: {} } }] } } });

const fromAccount = "anthropic:fixture-expired";
const toAccount = "anthropic:fixture-ready";
const accountFixture = (requests: { method: string; params: Record<string, unknown> }[], state: { account: string } = { account: fromAccount }): Options => ({
  attached: true,
  joined: { messages: [{ id: "prompt", role: "user", content: [{ type: "text", text: "fixture prompt" }], failed_turn: { code: "auth_error", message: "fixture login failed" } }] },
  rpc: {
    hello: (params) => ({ result: { protocol_version: "1.2", capabilities: { features: params.features,
      requests: params.role === "observer" ? ["status"] : ["account_list", "account_switch", "login_start", "login_status"] } } }),
    status: () => ({ result: { session: { session_id: "session", name: "Fixture chat" }, state: "idle" } }),
    account_list: () => ({ result: { revision: "a".repeat(64), data: { accounts: [fromAccount, toAccount].map(account => ({
      account, label: account.slice(10), current: state.account === account, available: account === toAccount, default: false, detail: null,
      usage: { freshness: "usage unknown", error: null, snapshot: null },
    })) } } }),
    login_start: params => { requests.push({ method: "login_start", params }); return { result: { state: "succeeded" } }; },
    account_switch: params => { requests.push({ method: "account_switch", params }); state.account = String(params.account); return { result: { account: state.account, replay: false } }; },
  },
});

async function proveSwitch(app: RenderResult, writes: string[]) {
  const dialog = app.getByRole("dialog", { name: "Review chat account switch" });
  const submit = dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  expect(dialog.textContent).toContain("Fixture chat");
  expect(dialog.textContent).toContain(fromAccount);
  expect(dialog.textContent).toContain("the failed request is not retried");
  expect(writes).not.toContain("account_switch");
  expect(disabled(submit)).toBe(true);
  await change(dialog.querySelector("input")!, toAccount);
  expect(disabled(submit)).toBe(false);
  return submit;
}

const recoveryWrite = (id: WriteSurfaceId, request: string): Row => {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  return { kind: "visible", options: accountFixture(calls), check: async (app, authority, writes, requests) => {
    const card = select(app, ".transcript .chat-auth-error");
    expect(card.querySelector('a[href="/settings/accounts"]')?.textContent).toBe("Open accounts");
    const control = select(app, tag(id));
    expect(disabled(control)).toBe(authority === "observer");
    if (authority === "observer") {
      await click(control);
      expect(card.textContent).toContain("this chat is pinned to its account, which failed to sign in.");
      if (id !== "auth.new-chat") expect(requests).not.toContain("account_list");
      return;
    }
    if (id === "auth.login") {
      const originalOpen = window.open;
      window.open = (() => ({ opener: window, closed: false, close() {} })) as typeof window.open;
      try {
        await click(control);
        const dialog = app.getByRole("dialog", { name: "review browser sign-in" });
        await click(dialog.querySelector("input")!);
        await click(dialog.querySelector('button[type="submit"]')!);
        expect(calls).toContainEqual({ method: "login_start", params: { provider: "claude", account: fromAccount } });
        expect(card.textContent).toContain("send your message again to retry.");
      } finally { window.open = originalOpen; }
    } else if (id === "auth.switch") {
      await click(control);
      await click(await proveSwitch(app, writes));
      expect(app.getByText(/Fixture chat: switched to/)).toBeTruthy();
      expect(calls).toEqual([{ method: "account_switch", params: { session_id: "session", account: toAccount } }]);
    } else await click(control);
    didWrite(writes, request);
  } };
};

test("chat account switch busy refusal permits one retry; a dropped reply is settled only by reading", async () => {
  const sockets: EventTarget[] = [];
  const state = { account: fromAccount };
  const options = accountFixture([], state);
  let attempts = 0;
  let readsAfterDrop = 0;
  const read = options.rpc!.account_list!;
  await withApp("controller", { ...options, sockets, rpc: { ...options.rpc,
    account_list: (params, requests) => {
      if (attempts >= 2) readsAfterDrop++;
      return read(params, requests);
    },
    account_switch: params => {
      if (++attempts === 1) return { error: { code: -32004, message: "fixture busy" } };
      if (attempts === 2) {
        state.account = String(params.account);
        (sockets.at(-1)! as EventTarget & { close(): void }).close();
      }
      return {};
    },
  } }, async (app, writes) => {
    await click(select(app, tag("auth.switch")));
    const submit = await proveSwitch(app, writes);
    await click(submit);
    expect(app.getByText(/Not changed. Zeta is busy/)).toBeTruthy();
    expect(attempts).toBe(1);
    await click(submit);
    expect(await app.findByText(/current account confirmed as anthropic:fixture-ready/, {}, { timeout: 3_000 })).toBeTruthy();
    expect(readsAfterDrop).toBeGreaterThan(0);
    expect(attempts).toBe(2);
    expect(writes).not.toContain("send");
  });
});

const browserLogin = (cancel: boolean): Row => {
  const sentinel = "https://signin.invalid/browser-only-fixture";
  return { kind: "visible", options: { path: "/settings/accounts", rpc: {
    account_list: () => ({ result: { revision: "a".repeat(64), data: { accounts: [] } } }),
    login_start: () => ({ result: { state: "pending", authorization_url: sentinel } }),
    login_status: () => ({ result: { state: "pending" } }),
    login_cancel: () => ({ result: { state: "succeeded" } }),
  } }, check: async (app, authority, writes, requests) => {
    if (authority === "observer") {
      // an observer waits for the banner's take control: no automatic take control, no red read error
      expect(await app.findByText("this tab cannot read this while zeta is full.")).toBeTruthy();
      expect(requests).not.toContain("account_list");
      expect(app.container.querySelector(tag("accounts.login"))).toBeNull();
      expect(app.container.querySelector(tag("accounts.login-cancel"))).toBeNull();
      return;
    }
    const originalOpen = window.open;
    const consoleCalls = ["log", "warn", "error", "debug", "info"].map(method => spyOn(console, method as "log"));
    const locations: string[] = [];
    window.open = (() => ({ opener: window, closed: false, close() {}, location: { replace: (url: string) => locations.push(url) } })) as typeof window.open;
    try {
      await click(await app.findByRole("button", { name: "Sign in to Claude" }));
      const dialog = app.getByRole("dialog", { name: "Review browser sign-in" });
      expect(writes).toEqual([]);
      expect(disabled(dialog.querySelector('button[type="submit"]')!)).toBe(true);
      await click(dialog.querySelector('input[type="checkbox"]')!);
      await click(dialog.querySelector('button[type="submit"]')!);
      didWrite(writes, "login_start");
      expect(app.getByText("Waiting for you to finish signing in")).toBeTruthy();
      expect(locations).toEqual([sentinel]);
      if (cancel) {
        await click(select(app, tag("accounts.login-cancel")));
        expect(writes).toEqual(["login_start"]);
        await click(app.getByRole("group").querySelector(".confirmation-actions :is(.ui-button-primary, .ui-button-danger)")!);
        expect(writes).toEqual(["login_start", "login_cancel"]);
        expect(app.getByText(/^Signed in at/)).toBeTruthy();
        expect(requests.filter(method => method === "account_list")).toHaveLength(2);
        expect(requests.filter(method => method !== "status" && !method.includes(" ")).at(-1)).toBe("account_list");
      }
      const contents = [document.documentElement.outerHTML, location.href, history.state,
        ...[localStorage, sessionStorage].map(store => Array.from({ length: store.length }, (_, i) => [store.key(i), store.getItem(store.key(i)!)])),
        ...consoleCalls.flatMap(spy => spy.mock.calls)];
      expect(JSON.stringify(contents)).not.toContain(sentinel);
    } finally { window.open = originalOpen; consoleCalls.forEach(spy => spy.mockRestore()); }
  } };
};

const mcpAddCanary = "fixture-private-command";
function mcpAdd(): Row {
  const method = "mcp_server_add";
  const roles: string[] = [];
  const before = { revision: "a".repeat(64), data: { items: [] } };
  const after = { revision: "b".repeat(64), data: { items: [{ name: "fixture-user", scope: "user", enabled: true,
    trusted: true, status: "configured", auth: "none", tool_count: 0, config: { transport: "stdio", command: "<redacted>" } }] } };
  let applied = false;
  return { kind: "visible", options: { path: "/settings/connections", roles, rpc: {
    hello: (params) => ({ result: { protocol_version: "1.2", capabilities: { features: params.features,
      requests: ["mcp_server_list", ...(params.role === "controller" ? [method] : [])] } } }),
    mcp_server_list: ({ scope }) => ({ result: applied && scope !== "project" ? after : before }),
    [method]: (params) => {
      expect(params.mutation).toMatchObject({ name: "fixture-user", scope: "user", command: mcpAddCanary });
      expect(document.querySelector<HTMLInputElement>('input[name="command"]')?.value).toBe("");
      applied = true;
      return { result: { ...after, restart: { serve: false, sessions: [], complete: true } } };
    },
  } }, check: async (app, authority, writes) => {
    const start = roles.length;
    const url = location.href;
    await click(select(app, tag("mcp.add")));
    if (authority === "observer") {
      // an observer takes control before the form opens; zeta is still full, so the banner says so and no form opens
      expect(await app.findByText(/^zeta is still full at .+\.$/)).toBeTruthy();
      expect(roles.slice(start)).toEqual(["controller"]);
      expect(app.queryByRole("textbox", { name: "connection name" })).toBeNull();
      expect(writes).toEqual([]);
      return;
    }
    await change(app.getByRole("textbox", { name: "connection name" }), "fixture-user");
    const command = app.getByLabelText("local command") as HTMLInputElement;
    await change(command, mcpAddCanary);
    await act(async () => { fireEvent.submit(command.form!); });
    expect(document.body.innerHTML).not.toContain(mcpAddCanary);
    expect(roles).toHaveLength(start);
    expect(writes).toEqual([]);
    const confirm = document.querySelector<HTMLButtonElement>(".confirmation-actions :is(.ui-button-primary, .ui-button-danger)")!;
    expect(confirm.disabled).toBe(true);
    await click(app.getByRole("checkbox", { name: "I reviewed the scope for this connection" }));
    expect(confirm.disabled).toBe(false);
    await act(async () => { fireEvent.submit(confirm.form!); });
    expect(command.value).toBe("");
    expect(location.href).toBe(url);
    expect(JSON.stringify([localStorage, sessionStorage])).not.toContain(mcpAddCanary);
    expect(app.getByText(/new sessions use this configuration/)).toBeTruthy();
    expect(roles.slice(start)).toEqual([]);
    expect(writes).toEqual([method]);
  } };
}


function mcpWrite(id: "mcp.enabled" | "mcp.trusted" | "mcp.remove" | "mcp.test", method: string): Row {
  // test and the enabled toggle exist only for a trusted project row; trust and remove start from an untrusted one
  const trusted = id === "mcp.test" || id === "mcp.enabled";
  const fixture = { name: "fixture-project", scope: "project", enabled: true, trusted, status: trusted ? "configured" : "pending trust",
    auth: "none", tool_count: 0, config: { transport: "stdio", command: "<redacted>" } };
  const view = (items: object[] = [fixture]) => ({ revision: "a".repeat(64), data: { items } });
  const roles: string[] = [];
  return { kind: "visible", options: { path: "/settings/connections/project/fixture-project", roles, rpc: {
    hello: (params) => ({ result: { protocol_version: "1.2", capabilities: { features: params.features,
      requests: ["mcp_server_list", ...(params.role === "controller" ? [method] : [])] } } }),
    mcp_server_list: ({ scope }) => ({ result: view(scope === "user" ? [] : [fixture]) }),
    [method]: () => id === "mcp.test" ? { result: { data: { status: "ok", tool_count: 1 } } } : ({ result: { ...view(id === "mcp.remove" ? [] : [{ ...fixture, enabled: false, trusted: true }]),
      restart: { serve: false, sessions: [], complete: true } } }),
  } }, check: async (app, authority, writes) => {
    const requestStart = roles.length;
    expect(roles.at(-1)).toBe(authority);
    const trigger = select(app, tag(id));
    await click(trigger);
    expect(writes).toEqual([]);
    expect(roles).toHaveLength(requestStart);
    if (id === "mcp.test") await click(app.getByRole("checkbox", { name: "I reviewed the scope" }));
    else if (id !== "mcp.enabled") await change(app.getByRole("textbox", { name: "Type fixture-project to confirm" }), "fixture-project");
    const confirm = document.querySelector<HTMLButtonElement>(".confirmation-actions :is(.ui-button-primary, .ui-button-danger)")!;
    expect(confirm.disabled).toBe(false);
    if (id === "mcp.enabled") await click(confirm);
    else await act(async () => { fireEvent.submit(confirm.form!); });
    if (authority === "observer") {
      expect(app.getByRole("alert").textContent).toContain("Too many tabs control zeta");
      expect(roles.slice(requestStart)).toEqual(["controller"]);
      expect(writes).toEqual([]);
    } else {
      expect(roles.slice(requestStart)).toEqual([]);
      expect(writes).toEqual([method]);
    }
  } };
}

function mcpOAuth(action: "start" | "cancel" | "logout", changed = false): Row {
  const name = "fixture-oauth";
  const sentinel = "http://127.0.0.1:31234/launch/browser-only-fixture";
  const roles: string[] = [];
  // `changed`: the configuration changes after the review opened, before the write is confirmed
  let edited = false;
  const fixture = { name, scope: "user", enabled: true, trusted: true, status: "configured", auth: "none", tool_count: 0,
    config: { transport: "streamable-http", url: "<redacted-url>", auth: { type: "oauth" } } };
  return { kind: "visible", options: { path: `/settings/connections/user/${name}`, roles, rpc: {
    hello: (params) => ({ result: { protocol_version: "1.2", capabilities: { features: params.features,
      requests: ["mcp_server_list", "mcp_auth_status", ...(params.role === "controller" ? ["mcp_auth_start", "mcp_auth_cancel", "mcp_auth_logout"] : [])] } } }),
    mcp_server_list: ({ scope }) => {
      const revision = (edited && action === "start" ? "b" : "a").repeat(64);
      const row = edited && action === "logout" ? { ...fixture,
        config: { ...fixture.config, auth: { type: "oauth", client_secret: "<redacted>" } } } : fixture;
      return { result: { revision, data: { items: scope === "project" ? [] : [row] } } };
    },
    mcp_auth_start: () => ({ result: { data: { state: "pending", authorization_url: sentinel } } }),
    mcp_auth_status: () => ({ result: { data: { state: "pending" } } }),
    mcp_auth_cancel: () => ({ result: { data: { state: "cancelled" } } }),
    mcp_auth_logout: () => ({ result: { data: { state: "unauthorized" } } }),
  } }, check: async (app, authority, writes) => {
    const replacements: string[] = [];
    const popup = { opener: window as Window | null, closed: false, close() { this.closed = true; }, location: {
      replace(url: string) { expect(popup.opener).toBeNull(); replacements.push(url); },
    } };
    const open = spyOn(window, "open").mockReturnValue(popup as unknown as Window);
    const consoleCalls = ["log", "warn", "error", "debug", "info"].map(method => spyOn(console, method as "log"));
    try {
      const startReview = async () => {
        await click(select(app, tag("mcp.auth-start")));
        const dialog = app.getByRole("dialog", { name: "Review OAuth sign-in" });
        expect(disabled(dialog.querySelector("button[type=submit]")!)).toBe(true);
        await click(app.getByRole("checkbox", { name: "I reviewed the scope" }));
        edited = changed;
        await act(async () => {
          fireEvent.submit(dialog.querySelector("form")!);
          expect(open).toHaveBeenCalledTimes(1);
        });
      };
      const initial = roles.length;
      if (action === "logout") {
        await click(select(app, tag("mcp.auth-logout")));
        const dialog = app.getByRole("dialog", { name: "Review saved sign-in deletion" });
        const proof = app.getByRole("textbox", { name: `Type ${name} to confirm` });
        await change(proof, "not-the-name");
        expect(disabled(dialog.querySelector("button[type=submit]")!)).toBe(true);
        await change(proof, name);
        expect(roles).toHaveLength(initial);
        edited = changed;
        await act(async () => { fireEvent.submit(dialog.querySelector("form")!); });
      } else {
        expect(app.container.querySelector(tag("mcp.auth-cancel"))).toBeNull();
        await startReview();
      }
      if (authority === "observer") {
        expect(app.getByRole("alert").textContent).toContain("Too many tabs control zeta");
        expect(roles.slice(initial)).toEqual(["controller"]);
        expect(writes).toEqual([]);
        expect(replacements).toEqual([]);
        return;
      }
      if (changed) {
        expect(writes, `${action}: stale review must not send an OAuth write`).toEqual([]);
        expect(app.getByRole("alert").textContent).toContain("Configuration changed elsewhere");
        expect(roles.slice(initial)).toEqual([]);
        expect(replacements).toEqual([]);
        if (action === "start") expect(popup.closed).toBe(true);
        return;
      }
      if (action === "cancel") {
        await click(select(app, tag("mcp.auth-cancel")));
        const group = app.getByRole("group", { name: /started saving the credential/ });
        expect(writes).toEqual(["mcp_auth_start"]);
        await click(group.querySelector(".confirmation-actions :is(.ui-button-primary, .ui-button-danger)")!);
      }
      expect(writes).toEqual(action === "cancel" ? ["mcp_auth_start", "mcp_auth_cancel"] : [`mcp_auth_${action}`]);
      expect(roles.slice(initial)).toEqual([]);
      expect(replacements).toEqual(action === "logout" ? [] : [sentinel]);
      expect(JSON.stringify([document.documentElement.outerHTML, location.href, history.state,
        ...[localStorage, sessionStorage].map(store => Array.from({ length: store.length }, (_, i) => store.getItem(store.key(i)!))),
        ...consoleCalls.flatMap(spy => spy.mock.calls)])).not.toContain(sentinel);
    } finally { open.mockRestore(); consoleCalls.forEach(spy => spy.mockRestore()); }
  } };
}

test.each(["start", "logout"] as const)("OAuth %s refuses a review that went stale before confirm", async (action) => {
  const row = mcpOAuth(action, true);
  await withApp("controller", row.options ?? {}, (app, writes, requests) => row.check(app, "controller", writes, requests));
});

const agentRun = (fields: object) => ({ session_id: "session", run_id: "fixture-run", parent_run_id: null, agent_type: "fixture-profile",
  description: "fixture task", turns_used: 1, tool_count: 0, started_at: "2026-01-01", finished_at: null, elapsed_seconds: 1, ...fields });
// the chat tab's agents dialog: every agent write targets the chat on screen ("session").
const agentOptions = (methods: string[], status: string, rpc: Options["rpc"] = {}, roles?: string[]): Options => ({ attached: true, roles, rpc: {
  hello: (params) => ({ result: { protocol_version: "1.2", capabilities: { features: params.features,
    requests: ["agent_run_catalog", ...(params.role === "controller" ? methods : [])] } } }),
  agent_run_catalog: () => ({ result: { revision: "1", data: { items: [agentRun({ status, accepts_follow_ups: status === "idle", current_step: status })] } } }),
  ...rpc,
} });
const openAgents = async (app: RenderResult, run?: string) => {
  await click(await app.findByRole("button", { name: "Agents" }));
  if (run) await click(await app.findByRole("button", { name: run }));
};

function agentControl(id: "agents.spawn" | "agents.cancel"): Row {
  const spawning = id === "agents.spawn";
  const method = spawning ? "child_run_spawn" : "child_run_cancel";
  const roles: string[] = [];
  return { kind: "visible", options: agentOptions([method], "running", {
    status: () => ({ result: { state: "idle", session: { session_id: "session", cwd: "/fixture",
      agent_catalog: [{ name: "fixture-profile", description: "fixture profile", tools: [] }] } } }),
    [method]: (params) => {
      expect(params).toEqual(spawning ? { session_id: "session", agent_type: "fixture-profile", task: "reviewed task", background: true }
        : { session_id: "session", run_id: "fixture-run", reason: "user_cancelled" });
      return { result: { data: { accepted: true, run_id: spawning ? "new-fixture-run" : "fixture-run", state: "cancelling" } } };
    },
  }, roles), check: async (app, authority, writes, _requests, emit) => {
    if (spawning) await openAgents(app);
    else {
      // the transcript's sub-agent row opens the dialog on its run
      await act(async () => { emit({ jsonrpc: "2.0", method: "event", params: { event: "child_idle", session_id: "session", data: { child_instance_id: "fixture-run", description: "fixture task" } } }); });
      await click(select(app, 'button[data-part="sub-agent"]'));
    }
    const before = roles.length;
    const written = writes.length;
    expect(roles.at(-1)).toBe(authority);
    if (authority === "observer") {
      // a read-only tab shows the control disabled with the read-only reason and writes nothing
      const control = spawning ? app.getByRole("button", { name: "+ spawn agent" }) : await app.findByRole("button", { name: "cancel run" });
      expect(disabled(control)).toBe(true);
      expect(app.getAllByText(READ_ONLY_REASON).length).toBeGreaterThan(0);
      // the click on the unavailable control opens no review
      await click(control);
      expect(document.querySelector(".confirmation-actions :is(.ui-button-primary, .ui-button-danger)") === null, "review opened").toBe(true);
      expect(writes.slice(written)).toEqual([]);
      return;
    }
    if (spawning) {
      await click(app.getByRole("button", { name: "+ spawn agent" }));
      await app.findByRole("option", { name: "fixture-profile" });
      await change(app.getByRole("combobox", { name: "profile" }), "fixture-profile");
      await change(app.getByRole("textbox", { name: "task" }), "reviewed task");
      await act(async () => { fireEvent.submit((select(app, tag(id)) as HTMLButtonElement).form!); });
    } else await click(await app.findByRole("button", { name: "cancel run" }));
    expect(roles).toHaveLength(before);
    expect(writes.slice(written)).toEqual([]);
    const confirm = document.querySelector<HTMLButtonElement>(".confirmation-actions :is(.ui-button-primary, .ui-button-danger)")!;
    expect(confirm.disabled).toBe(true);
    if (spawning) await click(app.getByRole("checkbox", { name: "I reviewed the scope" }));
    else await change(app.getByRole("textbox", { name: /Type fixture-profile · ture-run to confirm/ }), "fixture-profile · ture-run");
    expect(confirm.disabled).toBe(false);
    await act(async () => { fireEvent.submit(confirm.form!); });
    expect(await app.findByText(spawning ? /spawned fixture-profile:/ : /cancellation requested\./)).toBeTruthy();
    expect(writes.slice(written)).toEqual([method]);
    expect(roles.slice(before)).toEqual([]);
  } };
}

test("spawn from a chat refuses a parent that is not the chat on screen", async () => {
  await withApp("controller", agentOptions(["child_run_spawn"], "running", {
    status: () => ({ result: { state: "idle", session: { session_id: "other", cwd: "/fixture", agent_catalog: [{ name: "fixture-profile", tools: [] }] } } }),
  }), async (app, writes) => {
    await openAgents(app);
    await click(app.getByRole("button", { name: "+ spawn agent" }));
    expect(await app.findByText("this chat is not attached in this tab. reload the chat, then try again.")).toBeTruthy();
    expect(app.queryByRole("option", { name: "fixture-profile" })).toBeNull();
    expect(writes.filter((write) => write.startsWith("child_run"))).toEqual([]);
  });
});

// U7d: a spawn or cancel review that a route takes off screen while its request is in flight. the app holds the request above
// every route, so the chat's review shows it again, and no route lets the same write reach zeta twice.
// [what the user sees in the review afterwards: step chip, status line], or null for no review
type Held = [string, string] | null;
const busyText = "zeta is busy. wait for the parent to be idle, then try again.";
const notConfirmed = "We could not confirm this. Check the Agents list before trying again.";
const heldStates = {
  pending: ["Confirming…", "Finishing…"],
  ok: null,
  error: ["Not changed", busyText],
  unknown: ["Result unknown", notConfirmed],
  timeout: ["Result unknown", notConfirmed],
} as const satisfies Record<string, Held>;
type HeldState = keyof typeof heldStates;
const otherChat = { ...chat, session_id: "other", title: "Other fixture chat", updated_at: "2026-01-02" };
const nativeMatchMedia = window.matchMedia;
// happy-dom answers false for a comma-separated media list; a browser matches when any part matches
const narrowMedia = (query: string) => Object.defineProperty(nativeMatchMedia.call(window, query), "matches",
  { value: query.split(",").some((part) => nativeMatchMedia.call(window, part.trim()).matches) });
const happyViewport = (size: { width: number; height: number }) => (window as unknown as { happyDOM: { setViewport(size: { width: number; height: number }): void } }).happyDOM.setViewport(size);
const reviewDialog = () => [...document.querySelectorAll<HTMLDialogElement>("dialog.confirmation-dialog")].find((node) => node.open) ?? null;
const agentsDialog = () => document.querySelector<HTMLDialogElement>("dialog.chat-agents");
const popTo = (url: string) => act(async () => { history.replaceState({}, "", url); dispatchEvent(new PopStateEvent("popstate")); });
const loaded = (app: RenderResult, id: string) => waitFor(() => {
  expect(new URLSearchParams(location.search).get("chat")).toBe(id);
  expect(app.queryByText("loading chat…")).toBeNull();
  expect(app.queryByRole("button", { name: "Agents" })).not.toBeNull();
}, { timeout: 3000 });
const pick = async (app: RenderResult, id: string) => { await click(await waitFor(() => select(app, `a[data-chat-id="${id}"]`))); await loaded(app, id); };
const viaDrawer = async (app: RenderResult, id: string) => {
  await click(app.getByRole("button", { name: "open menu" }));
  await pick(app, id);
  expect(app.container.querySelector(".app-shell.drawer-open")).toBeNull();
};
// back at the chat the user opens nothing: a review the chat still holds shows by itself, with its agents dialog under it
const reopen = async (app: RenderResult) => { await act(async () => {}); return app; };
// `leave` takes the review off screen (or tries to) and gives the app now shown; `back` returns to the chat.
// `unmounts`: the route unmounts the review on 392f43e9
type Route = { leave(app: RenderResult, reload: () => Promise<RenderResult>): Promise<RenderResult | void>; back(app: RenderResult): Promise<RenderResult>; unmounts: boolean };
const unmountRoutes: Record<string, Route> = {
  "Esc chain": { unmounts: false, back: async (app) => app, leave: async () => {
    for (let press = 0; press < 5; press++) {
      await keydown(document.activeElement ?? document.body, "Escape");
      await act(async () => { fireEvent(reviewDialog()!, new Event("cancel", { cancelable: true })); });
    }
  } },
  // chromium's close watcher on a repeated Esc: a cancel the page cannot stop on every dialog, top down, then a close
  "nested Esc": { unmounts: false, back: async (app) => app, leave: async () => {
    for (let press = 0; press < 5; press++) await act(async () => {
      const group = [reviewDialog(), agentsDialog()].filter((node): node is HTMLDialogElement => !!node?.open);
      group.forEach((node) => fireEvent(node, new Event("cancel", { cancelable: false })));
      group.forEach((node) => node.close());
    });
  } },
  "Back/Forward": { unmounts: true, leave: async (app) => { await popTo("/?chat=other"); await loaded(app, "other"); },
    back: async (app) => { await popTo("/?chat=session"); await loaded(app, "session"); return reopen(app); } },
  "chat switch": { unmounts: true, leave: (app) => pick(app, "other"), back: async (app) => { await pick(app, "session"); return reopen(app); } },
  "drawer close at 390": { unmounts: true, leave: (app) => viaDrawer(app, "other"), back: async (app) => { await viaDrawer(app, "session"); return reopen(app); } },
  // another place from the sidebar: the chat surface stays mounted under it, so this one never lost the review
  "another place and back": { unmounts: false, leave: async (app) => {
    await click(select(app, 'nav a[href="/agents"]'));
    await waitFor(() => expect(location.pathname).toBe("/agents"));
  }, back: async (app) => { await pick(app, "session"); return reopen(app); } },
  // a reload keeps nothing in memory, so its review cannot come back: the Agents list is where to look
  reload: { unmounts: true, leave: (_app, reload) => reload(), back: async (app) => { await loaded(app, "session"); return reopen(app); } },
};
// each write's review from the chat's Agents dialog, sent as far as zeta. `send` reviews and confirms it again
const writeFlows = {
  spawn: { method: "child_run_spawn", ok: { accepted: true, run_id: "new-fixture-run" },
    after: [agentRun({ status: "running", accepts_follow_ups: false, current_step: "running" }), agentRun({ run_id: "new-fixture-run", description: "reviewed task", status: "running", accepts_follow_ups: false, current_step: "running" })],
    list: ["fixture-profile fixture taskrunning", "fixture-profile reviewed taskrunning"], send: async (app: RenderResult) => {
    if (!app.queryByRole("textbox", { name: "task" })) await click(app.getByRole("button", { name: "+ spawn agent" }));
    await app.findByRole("option", { name: "fixture-profile" });
    await change(app.getByRole("combobox", { name: "profile" }), "fixture-profile");
    await change(app.getByRole("textbox", { name: "task" }), "reviewed task");
    await act(async () => { fireEvent.submit((select(app, tag("agents.spawn")) as HTMLButtonElement).form!); });
    await click(app.getByRole("checkbox", { name: "I reviewed the scope" }));
    await act(async () => { fireEvent.submit(reviewDialog()!.querySelector("form")!); });
  } },
  cancel: { method: "child_run_cancel", ok: { accepted: true, run_id: "fixture-run", state: "cancelling" },
    after: [agentRun({ status: "finishing", accepts_follow_ups: false, current_step: "finishing" })], list: ["fixture-profile fixture taskfinishing"], send: async (app: RenderResult) => {
    if (!app.queryByRole("button", { name: "cancel run" })) await click(await waitFor(() => select(app, ".chat-agents-runs .agents-row")));
    await click(await app.findByRole("button", { name: "cancel run" }));
    await change(app.getByRole("textbox", { name: /Type fixture-profile · ture-run to confirm/ }), "fixture-profile · ture-run");
    await act(async () => { fireEvent.submit(reviewDialog()!.querySelector("form")!); });
  } },
} as const;

const heldTable = (Object.keys(writeFlows) as Array<keyof typeof writeFlows>).flatMap((write) => Object.keys(unmountRoutes)
  .flatMap((route) => (Object.keys(heldStates) as HeldState[]).map((state) => [write, route, state] as const)));
test.each(heldTable)("a %s review off screen by %s while its request ends %s: zeta gets it once, and the chat shows the outcome", async (write, routeName, state) => {
  const route = unmountRoutes[routeName]!;
  const flow = writeFlows[write];
  const narrow = routeName === "drawer close at 390";
  const viewport = { width: innerWidth, height: innerHeight };
  const realTimeout = globalThis.setTimeout;
  // the review's own bound (40 s for both kinds) is the only timer this row moves; every other timer runs for real
  const bounds: Array<() => void> = [];
  globalThis.setTimeout = ((run: () => void, ms?: number, ...rest: unknown[]) => ms === 40_000 ? (bounds.push(run), 0)
    : realTimeout(run, ms, ...rest)) as typeof setTimeout;
  if (narrow) { happyViewport({ width: 390, height: 844 }); window.matchMedia = narrowMedia; }
  const replies: Array<(reply: object) => void> = [];
  // zeta's catalog after the write applied
  let committed = false;
  try {
    await withApp("controller", { ...agentOptions([flow.method], "running", {
      status: () => ({ result: { state: "idle", session: { session_id: "session", cwd: "/fixture",
        agent_catalog: [{ name: "fixture-profile", description: "fixture profile", tools: [] }] } } }),
      resume: (params) => ({ result: { session: { session_id: params.session_id } } }),
      [flow.method]: () => new Promise((reply) => { replies.push(reply); }),
      agent_run_catalog: () => ({ result: { revision: "1", data: { items: committed ? flow.after : [agentRun({ status: "running", accepts_follow_ups: false, current_step: "running" })] } } }),
    }), extraChat: otherChat }, async (first, _writes, requests, _emit, reload) => {
      const sent = () => requests.filter((method) => method === flow.method).length;
      await openAgents(first);
      await flow.send(first);
      await waitFor(() => expect(sent()).toBe(1));
      expect(reviewDialog()?.querySelector(".confirmation-step")?.textContent).toBe("Confirming…");

      const left = await route.leave(first, reload) ?? first;
      if (route.unmounts) expect(reviewDialog(), "the route took the review off screen").toBeNull();
      // the request ends while the review is off screen
      const reply = { ok: { result: { data: flow.ok } }, error: { error: { code: -32004, message: "busy" } },
        unknown: { result: { data: { accepted: false } } } }[state as "ok" | "error" | "unknown"];
      if (reply) await act(async () => { replies[0]!(reply); });
      if (state === "timeout") { expect(bounds).toHaveLength(1); await act(async () => { bounds[0]!(); }); }
      const app = await route.back(left);

      const shown: Held = routeName === "reload" ? null : heldStates[state];
      // a settled success needs nothing from the user: the chat does not reopen its agents dialog
      if (state === "ok" && route.unmounts) expect(agentsDialog(), "no reopen after a success").toBeNull();
      await waitFor(() => {
        const review = reviewDialog();
        expect(review && [review.querySelector(".confirmation-step")?.textContent, review.querySelector(".confirmation-status")?.textContent]).toEqual(shown && [...shown]);
      });
      // the review is the top modal, over its agents dialog, and holds focus
      if (shown) expect([agentsDialog()?.hasAttribute("data-covered"), reviewDialog()!.hasAttribute("data-covered"), reviewDialog()!.contains(document.activeElement)],
        "review on top with focus").toEqual([true, false, true]);
      if (shown) expect([...reviewDialog()!.querySelectorAll<HTMLInputElement>(".confirmation-proof input")].map((input) => input.type === "checkbox" ? input.checked : input.value),
        "the proof the user gave").toEqual([write === "spawn" ? true : "fixture-profile · ture-run"]);
      if (state === "pending" && shown) expect(reviewDialog()!.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled, "a pending review cannot be sent again").toBe(true);
      // where focus goes when the review ends: its opener, or after a remount closed the spawn form, the form's toggle
      const opener = write === "cancel" ? "cancel run" : route.unmounts ? "+ spawn agent" : "review spawn";
      if (state === "pending" && shown) {
        const reads = requests.filter((method) => method === "agent_run_catalog").length;
        committed = true;
        await act(async () => { replies[0]!({ result: { data: flow.ok } }); });
        await waitFor(() => expect(reviewDialog(), "the commit closes the review").toBeNull());
        expect(document.activeElement?.textContent, "focus after the commit").toBe(opener);
        // the list on screen rereads once: a reader of a view the route unmounted reads nothing
        await waitFor(() => expect([...document.querySelectorAll(".chat-agents-runs .agents-row")].map((row) => row.textContent), "the list after the commit").toEqual(flow.list));
        expect(requests.filter((method) => method === "agent_run_catalog").length - reads, "catalog reads after the commit").toBe(1);
      }
      // the user sends the same write again while the first may still apply: zeta still gets one
      if ((state === "unknown" || state === "timeout") && shown) {
        await click(reviewDialog()!.querySelector<HTMLButtonElement>(".dialog-close")!);
        expect(document.activeElement?.textContent, "focus after Close").toBe(opener);
        await flow.send(app);
        await act(async () => {});
      }
      expect(sent(), "requests zeta received").toBe(1);
    });
  } finally {
    globalThis.setTimeout = realTimeout;
    if (narrow) { happyViewport(viewport); window.matchMedia = nativeMatchMedia; }
  }
});

// P-2: the header's page-code versions control said "History", which read as the chat's history
test("the chat header opens the page's code versions as Versions", async () => {
  await withApp("controller", { attached: true, http: (path) => path.endsWith("/versions") ? Response.json({ code: [], tools: [] }) : undefined }, async (app) => {
    const versions = await app.findByRole("button", { name: "Versions" });
    expect(app.queryByRole("button", { name: "History" })).toBeNull();
    await click(versions);
    expect(app.getByRole("dialog", { name: "Versions" })).toBeTruthy();
  });
});

// U2c strict M1, m1: the sign-in review closed itself at the caller's 20 s login_start limit with focus on <body>, and Go back
// lost focus too. now "Opening sign-in…" covers login_start, the review's 45 s bound is its only limit, and the review ends
// on the owner's unknown line with focus kept in it; closing it gives focus back to the button that opened it
test.each(["hung login_start", "go back"] as const)("sign-in review, %s: it never closes on its own, and focus comes back to its opener", async (path) => {
  const realTimeout = globalThis.setTimeout;
  const bounds: Array<() => void> = [];
  globalThis.setTimeout = ((run: () => void, ms?: number, ...rest: unknown[]) => ms === 45_000 ? (bounds.push(run), 0)
    : realTimeout(run, ms, ...rest)) as typeof setTimeout;
  const originalOpen = window.open;
  window.open = (() => ({ opener: window, closed: false, close() {}, location: { replace() {} } })) as unknown as typeof window.open;
  try {
    await withApp("controller", { path: "/accounts", rpc: {
      account_list: () => ({ result: { revision: "a".repeat(64), data: { accounts: [] } } }),
      // zeta never answers; only the review's bound ends the wait
      login_start: () => new Promise(() => {}),
    } }, async (app, writes) => {
      const opener = await app.findByRole("button", { name: "Sign in to Claude" });
      await click(opener);
      const dialog = app.getByRole("dialog", { name: "Review browser sign-in" });
      if (path === "go back") {
        await click(within(dialog).getByRole("button", { name: "Go back" }));
        await act(async () => {});
        expect(document.activeElement === opener, `focus: ${document.activeElement?.outerHTML.slice(0, 80)}`).toBe(true);
        return;
      }
      await click(dialog.querySelector('input[type="checkbox"]')!);
      await click(dialog.querySelector('button[type="submit"]')!);
      await waitFor(() => expect(writes).toEqual(["login_start"]));
      expect([dialog.querySelector(".confirmation-step")?.textContent, dialog.querySelector(".confirmation-status")?.textContent]).toEqual(["Confirming…", "Opening sign-in…"]);
      // past the caller's old 20 s limit nothing changes: there is no other timer
      expect(bounds).toHaveLength(1);
      await act(async () => { bounds[0]!(); });
      await waitFor(() => expect(dialog.querySelector(".confirmation-status")?.textContent).toBe("We could not confirm this. Check Accounts before trying again."));
      expect(dialog.open && dialog.contains(document.activeElement), "the review stays, with focus in it").toBe(true);
      await click(within(dialog.querySelector("footer")!).getByRole("button", { name: "Close" }));
      await act(async () => {});
      expect(app.queryByRole("dialog", { name: "Review browser sign-in" })).toBeNull();
      const back = app.queryByRole("button", { name: "Sign in to Claude" });
      expect(!!back && document.activeElement === back, `focus: ${document.activeElement?.outerHTML.slice(0, 80)}`).toBe(true);
      expect(writes).toEqual(["login_start"]);
    });
  } finally { globalThis.setTimeout = realTimeout; window.open = originalOpen; }
});

// the chat shows a held spawn or cancel again only while it needs the user: a request in flight, or a result that is unknown
// or failed. a settled success never reopens it, and it waits while the user types in a field
test("a held agents review does not take focus from a field with typed text; it opens when the field loses focus", async () => {
  await withApp("controller", { attached: true }, async (app) => {
    await loaded(app, "session");
    const field = app.getByRole("textbox", { name: "message" });
    await change(field, "a draft in progress");
    await act(async () => { field.focus(); });
    const attempt = { level: 2, kind: "agentsSpawn", at: "session", title: "spawn an agent", action: "spawn agent", keep: "keep draft",
      effect: "spawn worker", scope: "chat", current: "no child", after: "runs", undo: "no", proof: { kind: "scope" },
      execute: () => new Promise(() => {}), checkResult: async () => ({ status: "unknown" }) } as unknown as Parameters<typeof tabReviews.send>[1];
    await act(async () => { void tabReviews.send(reviewKey("agentsSpawn", "session"), attempt); });
    expect([agentsDialog(), reviewDialog(), document.activeElement === field], "typing: nothing opens, focus stays").toEqual([null, null, true]);
    await act(async () => { field.blur(); fireEvent.focusOut(field); });
    await waitFor(() => expect(reviewDialog()?.querySelector(".confirmation-status")?.textContent).toBe("Finishing…"));
  });
});

test("/agents is read-only: no agent write surface, and a run says where to control it", async () => {
  await withApp("controller", { ...agentOptions(["child_run_spawn", "child_run_cancel", "child_run_send"], "idle"), attached: false, path: "/agents/session/fixture-run" }, async (app) => {
    await app.findByRole("heading", { name: /fixture task/ });
    expect(app.getByRole("link", { name: "Open chat" }).getAttribute("href")).toContain("chat=session");
    expect(app.container.querySelector('[data-write-surface^="agents."]')).toBeNull();
  });
});

// a chat with two user turns; `fork_message` from the first turn leaves only it, `switch_branch` to "leaf-1" restores both
const branchRows = [
  { id: "u1", role: "user", content: [{ type: "text", text: "first question" }] },
  { id: "a1", role: "assistant", content: [{ type: "text", text: "first reply" }] },
  { id: "u2", role: "user", content: [{ type: "text", text: "second question" }] },
  { id: "a2", role: "assistant", content: [{ type: "text", text: "second reply" }] },
];
const BRANCH_REQUESTS = ["session_tree", "fork_message", "switch_branch"];
function branchChat(extra: { status?: object; branched?: boolean } = {}) {
  // like zeta: branches are listed in head entry order, and a switch re-anchors the target leaf under a new, newest id
  const server = { forked: Boolean(extra.branched), heads: extra.branched ? [{ id: "leaf-1", label: "second question", forked: false }, { id: "leaf-2", label: "first question", forked: true }] : [{ id: "leaf-1", label: "second question", forked: false }], next: 3, calls: [] as { method: string; params: Record<string, unknown> }[] };
  const status = extra.status ?? { session: { session_id: "session" }, state: "idle" };
  const tree = () => ({ result: { branches: server.heads.map((head) => ({ id: head.id, label: head.label, depth: server.heads.length > 1 ? 1 : 0, current: head.forked === server.forked })) } });
  const record = (method: string, params: Record<string, unknown>) => { server.calls.push({ method, params }); };
  const options: Options = { attached: true, rpc: {
    hello: (params) => ({ result: { protocol_version: "1.2", capabilities: { features: params.features, requests: BRANCH_REQUESTS } } }),
    session_history_and_subscribe: () => ({ result: { messages: server.forked ? branchRows.slice(0, 1) : branchRows, next_before: null, status } }),
    session_tree: tree,
    fork_message: (params) => { record("fork_message", params); server.forked = true; server.heads.push({ id: `leaf-${server.next++}`, label: "first question", forked: true }); return tree(); },
    switch_branch: (params) => {
      record("switch_branch", params);
      const target = server.heads.find((head) => head.id === params.head_id)!;
      server.forked = target.forked;
      server.heads = [...server.heads.filter((head) => head !== target), { ...target, id: `leaf-${server.next++}` }];
      return tree();
    },
  } };
  return { server, options };
}
const branchFrom = async (app: RenderResult, text: string) => {
  const bubble = await app.findByText(text, { selector: ".transcript *" });
  const control = bubble.closest(".user-turn")?.querySelector<HTMLElement>(tag("chat.branch-from")) ?? null;
  expect(control, `branch from here under "${text}"`).not.toBeNull();
  return control;
};
const chip = (app: RenderResult) => app.container.querySelector<HTMLElement>(".branch-chip");

const rows: Record<WriteSurfaceId, Row> = {
  "accounts.login": browserLogin(false),
  "accounts.login-cancel": browserLogin(true),
  "agents.spawn": agentControl("agents.spawn"),
  "agents.cancel": agentControl("agents.cancel"),
  "agents.send": { kind: "visible", options: agentOptions(["child_run_send"], "idle", {
    child_run_send: (params) => {
      expect(params).toEqual({ session_id: "session", run_id: "fixture-run", text: "fixture follow-up" });
      return { result: { accepted: true, run_id: "fixture-run" } };
    },
  }), check: async (app, authority, writes) => {
    await openAgents(app, "fixture-profile fixture task idle");
    const written = writes.length;
    const field = await app.findByRole("textbox", { name: "message fixture-profile" }) as HTMLTextAreaElement;
    const control = select(app, tag("agents.send"));
    expect(control.textContent).toBe("send to fixture-profile");
    expect(disabled(control)).toBe(true);
    await change(field, "fixture follow-up");
    expect(disabled(control)).toBe(authority === "observer");
    expect(writes.slice(written)).toEqual([]);
    if (authority === "observer") {
      expect(app.getAllByText(READ_ONLY_REASON).length).toBeGreaterThan(0);
    } else {
      await click(control);
      expect(await app.findByText("message accepted by zeta.")).toBeTruthy();
      didWrite(writes, "child_run_send");
      expect((app.getByRole("textbox", { name: "message fixture-profile" }) as HTMLTextAreaElement).value).toBe("");
    }
  } },
  "create.retry": creationAction("retry"),
  "create.discard": creationAction("discard"),
  // this tab already keeps a chat running and zeta refuses to park one more: "stop ... and open new chat" stops it, then retries
  "busy.retry": { kind: "visible", absent: true, options: { extraChat: { ...chat, session_id: "parked", title: "Parked chat" }, rpc: {
    new_session: (_params, requests) => requests.includes("abort") ? undefined as never : { error: { code: -32004, message: "parked limit", data: { reason: "parked_limit", parked: ["parked"] } } },
    // the stopped chat closed: it is no longer parked
    status: (_params, requests) => ({ result: { session: { session_id: "session" }, state: "idle", parked_sessions: requests.includes("abort") ? [] : [{ session_id: "parked", state: "running", pending_approvals: 0 }] } }),
  } }, check: async (app, authority, writes) => {
    await click(select(app, tag("shell.new-chat")));
    if (authority === "observer") {
      expect(Boolean(app.container.querySelector(tag("busy.retry")))).toBe(false);
      await keydown(select(app, '[data-part="composer"]'), "Enter");
    } else {
      // click the notice the moment it shows, before React's queued effects run (a slow machine): the stop must still run
      let control: HTMLElement | null = null;
      let before = 0;
      const observer = new MutationObserver(() => {
        const shown = app.container.querySelector<HTMLElement>(tag("busy.retry"));
        if (!shown || control) return;
        control = shown;
        observer.disconnect();
        before = writes.length;
        fireEvent.click(shown);
      });
      observer.observe(app.container, { childList: true, subtree: true });
      try { await waitFor(() => expect(control).not.toBeNull(), { timeout: 4000 }); } finally { observer.disconnect(); }
      expect(control!.textContent).toBe('Stop "Parked chat" and open new chat');
      expect(disabled(control!)).toBe(false);
      await waitFor(() => didWrite(writes.slice(before), "new_session"));
      // the kept chat's reopen and the stop's resume of the stopped chat, its abort, then the refused swap again
      const order = writes.slice(before).filter((write) => ["resume", "abort", "new_session"].includes(write));
      expect(order.slice(0, 4)).toEqual(["resume", "resume", "abort", "new_session"]);
    }
  } },
  "approval.approve": approval("approve"),
  "approval.deny": approval("deny"),
  "delivery.retry": { kind: "visible", absent: true, options: { attached: true, unsent: true }, check: async (app, authority, writes) => {
    if (authority === "observer") {
      expect(Boolean(app.container.querySelector(tag("delivery.retry")))).toBe(false);
      await keydown(select(app, '[data-part="composer"]'), "Enter");
    } else {
      const before = writes.length;
      const retry = select(app, tag("delivery.retry"));
      expect(disabled(retry)).toBe(false);
      await click(retry);
      didWrite(writes.slice(before), "send");
    }
  } },

  "auth.login": recoveryWrite("auth.login", "login_start"),
  "auth.switch": recoveryWrite("auth.switch", "account_switch"),
  "auth.new-chat": recoveryWrite("auth.new-chat", "new_session"),
  "composer.account-switch": { kind: "command", options: accountFixture([]), check: async (app, authority, writes, requests) => {
    const run = async (text: string) => {
      const field = select(app, '[data-part="composer"] textarea');
      await change(field, text);
      await keydown(field, "Enter");
    };
    if (authority === "observer") {
      expect(select(app, '[data-part="composer"] textarea').getAttribute("placeholder")).toBe("read-only");
      expect(requests).not.toContain("account_list");
      return;
    }
    await run("/accounts");
    expect(app.queryByRole("dialog", { name: "Review chat account switch" })).toBeNull();
    expect(writes).not.toContain("account_switch");
    await run(`/accounts ${toAccount}`);
    await click(await proveSwitch(app, writes));
    expect(writes.filter(write => write === "account_switch")).toHaveLength(1);
    expect(app.getByText(/Fixture chat: switched to/)).toBeTruthy();
    expect(writes).not.toContain("send");
  } },
  "settings.theme": setting("settings.theme", "theme", ' button[aria-checked="false"]'),
  "settings.ui-font": setting("settings.ui-font", "uiFont", ' button[aria-checked="false"]'),
  "settings.code-font": setting("settings.code-font", "codeFont", ' button[aria-checked="false"]'),
  "settings.size": setting("settings.size", "size", ' button[aria-checked="false"]'),
  "settings.density": setting("settings.density", "density", ' button[aria-checked="false"]'),
  "settings.vim": setting("settings.vim", "vim"),
  "settings.notify": withNotifications(setting("settings.notify", "notify")),
  "settings.auto-approve": setting("settings.auto-approve", "autoApproveDefault", "", true),
  "settings.reset": setting("settings.reset", "size", "", true),
  "shell.new-chat": button(tag("shell.new-chat"), "new_session"),
  "page-chat.new": dockedWrite("page-chat.new", "new_session"),
  "composer.auto-approve": button(tag("composer.auto-approve"), "set_settings", { attached: true, rpc: { set_settings: (params) => ({ result: { approval_mode: params.approval_mode } }) } }),
  "composer.create-mode": button(tag("composer.create-mode"), "POST /api/pages/page/create-mode", { attached: true }),
  "composer.send": composer("send"),
  "composer.steer": composer("steer", running),
  "composer.abort": composer("abort", running),
  "empty.send": button(`${tag("empty.send")} button`, "send", { attached: true, tool: { ...insert, description: "Add a fixture book" } }),
  "empty.create": button(`${tag("empty.send")} button`, "mcp_refresh_tools", { attached: true }),
  "empty.continue": button(`${tag("empty.send")} button:last-child`, "resume", { chat: { ...chat, last_state: "approval" } }),
  "missing.new-chat": button(tag("missing.new-chat"), "new_session", { attached: true, http: (path) => path.startsWith("/api/chats?") ? Response.json({ chats: [], next: null, approval_count: 0 }) : undefined }),
  "header.rename": { kind: "visible", absent: true, options: { attached: true }, check: async (app, authority, writes) => {
    const title = select(app, tag("header.rename"));
    expect(title.tagName).toBe(authority === "controller" ? "BUTTON" : "STRONG");
    await click(title);
    if (authority === "controller") {
      const editor = select(app, ".chat-title-edit");
      await change(editor, "renamed fixture");
      await keydown(editor, "Enter");
      didWrite(writes, 'PATCH /api/chats/session {"title":"renamed fixture"');
    } else expect(Boolean(app.container.querySelector(".chat-title-edit"))).toBe(false);
  } },
  "sidebar.rename": { kind: "visible", absent: true, options: { attached: true }, check: async (app, authority, writes) => {
    const control = app.container.querySelector<HTMLElement>(tag("sidebar.rename"));
    expect(Boolean(control)).toBe(authority === "controller");
    if (authority === "observer") { await keydown(select(app, ".chat-row"), "F2"); return; }
    await click(control!);
    const editor = select(app, '.chat-row input');
    await change(editor, "renamed from sidebar");
    await keydown(editor, "Enter");
    didWrite(writes, 'PATCH /api/chats/session {"title":"renamed from sidebar"');
  } },
  "keyboard.commands": { kind: "command", absent: true, check: async (_app, authority, writes) => {
    await keydown(window, "o", { ctrlKey: !isMac, metaKey: isMac, shiftKey: true });
    if (authority === "controller") didWrite(writes, "new_session");
  } },
  "history.restore": { kind: "visible", options: { http: (path) => path.endsWith("/versions") ? Response.json({ code: [1, 2].map((version) => ({ version, created_at: "2026-01-01", active: version === 2, failed: false, stale: false, restored_from: null })), tools: [] }) : undefined }, check: async (app, authority, writes) => {
    await click(select(app, '.chat-actions > button:not([data-write-surface])'));
    const restore = select(app, tag("history.restore"));
    expect(disabled(restore)).toBe(authority === "observer");
    await click(restore);
    if (authority === "controller") {
      await click(select(app, '.history-confirm ' + tag("history.restore")));
      didWrite(writes, "POST /api/pages/page/code/restore");
    }
  } },
  "library.create": { kind: "visible", options: library(true), check: async (app, authority, writes) => {
    // library tabs start as observers either way; "+ new" takes control only if the controller slot is free.
    await click(select(app, tag("library.create")));
    if (authority === "observer") {
      expect(app.getByText(/^zeta is still full at .+\.$/)).toBeTruthy();
      expect(app.container.querySelector(".library-editor")).toBeNull();
      return;
    }
    await change(select(app, '.library-editor input[aria-describedby$="-rules"]'), "fixture-skill");
    await change(app.getByLabelText("description") as HTMLElement, "synthetic skill");
    await click(app.getByText("save skill", { selector: "button", exact: true }));
    expect(await app.findByText(/^saved fixture-skill to home · skills\/fixture-skill\.md\. running sessions pick up the change at their next catalog refresh\.$/)).toBeTruthy();
    didWrite(writes, "skill_write");
  } },
  "library.edit": { kind: "visible", options: libraryFile, check: async (app, authority, writes) => {
    // the edit control appears on a revealed file that zeta sent as a raw document; it takes control like "+ new".
    await click(await app.findByRole("button", { name: /fixture-skill/ }));
    await click(app.getByText("show skill text", { selector: "button", exact: true }));
    await click(await app.findByText("Edit", { selector: tag("library.edit"), exact: true }));
    if (authority === "observer") {
      expect(app.getByText(/^zeta is still full at .+\.$/)).toBeTruthy();
      expect(app.container.querySelector(".library-editor")).toBeNull();
      return;
    }
    await change(select(app, ".library-editor textarea"), `${fixtureFile}more\n`);
    await click(app.getByText("save skill", { selector: "button", exact: true }));
    expect(await app.findByText(/^saved fixture-skill to home · skills\. running sessions pick up the change at their next catalog refresh\.$/)).toBeTruthy();
    didWrite(writes, "skill_write");
  } },
  "mcp.add": mcpAdd(),
  "mcp.enabled": mcpWrite("mcp.enabled", "mcp_server_set_enabled"),
  "mcp.trusted": mcpWrite("mcp.trusted", "mcp_server_set_trusted"),
  "mcp.test": mcpWrite("mcp.test", "mcp_server_test"),
  "mcp.auth-start": mcpOAuth("start"),
  "mcp.auth-cancel": mcpOAuth("cancel"),
  "mcp.auth-logout": mcpOAuth("logout"),
  "mcp.remove": mcpWrite("mcp.remove", "mcp_server_remove"),
  "settings.telemetry": { kind: "visible", options: homeSettings, check: async (app, authority, writes) => {
    // a controller tab sends the one update; a fallback observer tab (zeta full) is refused before it sends.
    await click(await app.findByRole("switch", { name: "Record telemetry" }));
    const dialog = await app.findByRole("dialog", { name: "Turn on telemetry?" });
    await click(app.getByRole("checkbox", { name: "I understand this applies to every zeta on this computer." }));
    await click(within(dialog).getByRole("button", { name: "Turn on telemetry" }));
    if (authority === "observer") {
      expect((await app.findByRole("alert")).textContent).toBe("Not changed. Too many tabs control zeta, or another app does. Close one, then try again.");
      return;
    }
    expect(await app.findByText("Saved. Restart zeta to start recording.")).toBeTruthy();
    expect(app.getByRole("switch", { name: "Record telemetry" }).getAttribute("aria-checked")).toBe("true");
    // the restart detail sits behind Details
    expect(app.getByText("Restart zeta serve to finish. Achilles reconnects by itself.").closest("details")).toBeTruthy();
    didWrite(writes, "home_settings_update");
  } },
  "sessions.continue": { kind: "visible", options: { ...sessionDetail(), roles: [] }, check: async (app, authority, writes, requests) => {
    const action = await app.findByRole("button", { name: /continue in chat/i });
    expect(disabled(action)).toBe(false);
    // an observer here is the zeta-full case: its controller hello was refused first
    const opened = authority === "observer" ? ["controller", "observer"] : ["controller"];
    expect(rows["sessions.continue"].options!.roles).toEqual(opened);
    expect(writes).toEqual([]);
    action.focus();
    await click(action);
    expect(rows["sessions.continue"].options!.roles).toEqual(authority === "observer" ? [...opened, "controller"] : opened);
    if (authority === "observer") {
      expect(await app.findByText(/^zeta is still full at .+\.$/)).toBeTruthy();
      expect(location.pathname).toBe("/sessions/session");
      expect(document.activeElement).toBe(action);
      expect(writes).toEqual([]);
    } else {
      expect(location.pathname + location.search + location.hash).toBe("/?chat=session#continue-chat");
      expect(writes).toEqual(['POST /api/pages/home/chats {"session_id":"session"}']);
    }
  } },
  // a stored state that differs from the attached chat's is written; the same state is not (each write reloads every list)
  "passive.last-state": { kind: "passive", options: { attached: true, chat: { ...chat, last_state: "running" } }, check: async (_app, authority, writes) => {
    if (authority === "controller") didWrite(writes, 'PATCH /api/chats/session {"last_state":');
  } },
  "passive.first-message": { kind: "passive", options: { attached: true, chat: { ...chat, title: null, message_sent: false, titled_by_user: false } }, check: async (app, authority, writes, requests) => {
    await composer("send").check(app, authority, writes, requests);
    if (authority === "controller") didWrite(writes, 'PATCH /api/chats/session {"message":true,"first_message":"fixture prompt"');
  } },
  "passive.title": { kind: "passive", options: { attached: true, chat: { ...chat, titled_by_user: false }, rpc: { resume: () => ({ result: { session: { name: "updated title" } } }) } }, check: async (_app, authority, writes) => {
    if (authority === "controller") didWrite(writes, 'PATCH /api/chats/session {"title":"updated title"');
  } },
  "passive.attachment": { kind: "passive", options: { attached: true }, check: async (_app, authority, writes, requests) => {
    expect(requests).toContain("session_history_and_subscribe");
    if (authority === "controller") didWrite(writes, "resume");
  } },
  "passive.repair": { kind: "passive", options: { attached: true, chat: { ...chat, title: null, message_sent: false, titled_by_user: false }, joined: { messages: [userMessage] } }, check: async (_app, authority, writes) => {
    if (authority === "controller") didWrite(writes, 'PATCH /api/chats/session {"first_message":"Fixture history title"');
  } },
  "palette.commands": { kind: "command", options: { browserPreference: "vim" }, check: async (app, authority, writes) => {
    await click(select(app, ".palette-button"));
    expect(WRITE_SURFACES.find(({ id }) => id === "palette.commands")).toMatchObject({ channel: "http-and-storage", observer: "browser-only" });
    expect(Boolean(app.queryByText("toggle create mode", { exact: true }))).toBe(authority === "controller");
    await click(app.getByText("toggle vim mode", { exact: true }));
    expect(getSettings().vim).toBe(true);
    expect(JSON.parse(localStorage.getItem(SETTINGS_KEY)!).vim).toBe(true);
    expect(writes).toEqual([]);
  } },
  "chat.branch-from": { kind: "visible", options: branchChat().options, check: async (app, authority, writes) => {
    const control = await branchFrom(app, "first question");
    expect(control, "branch from here").not.toBeNull();
    expect(disabled(control!)).toBe(authority === "observer");
    await click(control!);
    if (authority === "controller") didWrite(writes, "fork_message");
  } },
  "chat.branch-switch": { kind: "visible", options: branchChat({ branched: true }).options, check: async (app, authority, writes) => {
    await waitFor(() => expect(chip(app)?.getAttribute("aria-label")).toBe("branch 2 of 2"));
    await click(chip(app)!);
    const other = select(app, `.branch-list ${tag("chat.branch-switch")}:not([aria-current])`);
    expect(disabled(other)).toBe(authority === "observer");
    await click(other);
    if (authority === "controller") didWrite(writes, "switch_branch");
  } },
};

test.each(WRITE_SURFACES)("public authority: $id", async ({ id, visibility }) => {
  expect(Object.keys(rows).sort()).toEqual(WRITE_SURFACES.map(({ id }) => id).sort());
  const row = rows[id]!;
  expect(row.kind === "local-only" ? "visible" : row.kind).toBe(visibility);
  for (const authority of ["observer", "controller"] as const) {
    const undo = row.setup?.();
    try { await withApp(authority, row.options ?? {}, (app, writes, requests, emit) => row.check(app, authority, writes, requests, emit)); } finally { undo?.(); }
  }
});

test.each([
  ["child", { parent_session_id: "parent" }, "This is a sub-agent's chat. Open its parent chat to continue."],
  ["leased", { in_use: true, owner_pid: 999999 }, "This chat is open in another Zeta window. Close it there, then try again."],
  ["offline", {}, "Connect to zeta to continue this chat."],
  ["pending", {}, "Opening this chat…"],
] as const)("session continuation detail: %s", async (name, metadata, reason) => {
  const sockets: EventTarget[] = [];
  const options = { ...sessionDetail(metadata), sockets };
  await withApp("controller", options, async (app, writes) => {
    const action = await app.findByRole("button", { name: /continue in chat/i });
    if (name === "offline") await act(async () => { sockets[0]!.dispatchEvent(new Event("close")); });
    if (name === "pending") {
      // The scheduled hello reply has not reached the app in this synchronous click task.
      act(() => { fireEvent.click(action); });
      expect(action.textContent).toMatch(/^continuing…$/i);
    }
    expect(disabled(action)).toBe(true);
    expect(document.getElementById(action.getAttribute("aria-describedby")!)?.textContent).toBe(reason);
    expect(app.container.textContent).not.toContain("999999");
    expect(writes).toEqual([]);
    if (name === "pending") await act(async () => {});
  });
});

for (const authority of ["controller", "observer"] as const) test(`continuation attachment and replay: ${authority}`, async () => {
  const divider = "today · continuing session session. zeta keeps the full history; new messages append to it.";
  await withApp(authority, { path: "/?chat=session#continue-chat", chat, joined: { messages: [userMessage] } }, async (app, writes, _requests, emit) => {
    const old = await app.findByText("Fixture history title", { selector: '.transcript *' });
    if (authority === "observer") {
      expect(writes).toEqual([]);
      expect(app.queryByText(divider)).toBeNull();
      expect(location.hash).toBe("#continue-chat");
      return;
    }
    const marker = await app.findByText(divider);
    expect(marker.getAttribute("role")).toBe("status");
    expect(old.compareDocumentPosition(marker) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(writes.filter((method) => method === "resume")).toHaveLength(1);
    expect(location.hash).toBe("");
    expect(document.activeElement).toBe(app.getByRole("textbox", { name: "message" }));
    await act(async () => { emit({ jsonrpc: "2.0", method: "event", params: { event: "user_message", session_id: "session", text: "Fixture appended message", mode: "send" } }); });
    const appended = await app.findByText("Fixture appended message");
    expect(marker.compareDocumentPosition(appended) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
  if (authority === "controller") await withApp(authority, { attached: true, joined: { messages: [userMessage] } }, async (app) => {
    await app.findByText("Fixture history title", { selector: '.transcript *' });
    expect(app.queryByText(divider)).toBeNull();
  });
});

test.each([
  [-32004, "session_owned", "This chat is open in another Zeta window. Close it there, then try again."],
  [-32003, "session_not_found", "This chat no longer exists. Refresh the list of chats."],
] as const)("continuation attachment sanitizes %s %s", async (code, reason, copy) => {
  const resume = () => ({ error: { code, message: "fixture raw error 999999", data: { code: reason, owner: { pid: 999999, surface: "fixture surface" } } } });
  await withApp("controller", { path: "/?chat=session#continue-chat", chat, rpc: { resume } }, async (app, writes) => {
    expect(await app.findByText(copy, {}, { timeout: 3000 })).toBeTruthy();
    expect(writes).toEqual(Array(code === -32004 ? 4 : 1).fill("resume"));
    expect(app.container.textContent).not.toContain("999999");
    expect(app.queryByRole("textbox", { name: "message" })).toBeNull();
  });
});

test.each([
  ["no library_write_v1", library(true, false, true), false, false],
  ["the controller lacks skill_write", library(true, true, false), true, false],
  ["neither", library(false), false, false],
  ["both", library(true), true, true],
] as const)("library create control renders only with the write capability: %s", async (_name, options, shown, saves) => {
  await withApp("controller", options, async (app, writes) => {
    await app.findByText("no skills found");
    expect(Boolean(app.container.querySelector(tag("library.create")))).toBe(shown);
    if (shown) {
      // without the write method the control stays, disabled, and says why; with it, the form opens with save.
      expect(disabled(select(app, tag("library.create")))).toBe(!saves);
      expect(Boolean(app.queryByText("this zeta does not allow saving here"))).toBe(!saves);
      await click(select(app, tag("library.create")));
      expect(Boolean(app.container.querySelector(".library-editor"))).toBe(saves);
      expect(Boolean(app.queryByText(/^save/, { selector: "button" }))).toBe(saves);
    }
    expect(writes).toEqual([]);
  });
});

test("a library take-control refusal still shows after the observer socket is replaced during the attempt", async () => {
  const sockets: (EventTarget & { close(): void })[] = [];
  const base = library(true);
  const hello = base.rpc!.hello!;
  const options: Options = { ...base, sockets: sockets as EventTarget[], rpc: { ...base.rpc, hello: async (params, requests) => {
    if (params.role !== "controller") return hello(params, requests);
    if (sockets.length > 1) sockets.at(-2)!.close(); // after load: the observer drops while the controller handshake is in flight
    return { error: { code: -32001, message: "controller occupied" } };
  } } };
  await withApp("observer", options, async (app) => {
    await app.findByText("no skills found");
    await click(select(app, tag("library.create")));
    expect(await app.findByText(/^zeta is still full at .+\.$/, {}, { timeout: 3_000 })).toBeTruthy();
    expect(await app.findByText("no skills found", {}, { timeout: 3_000 })).toBeTruthy();
    expect(app.getByText(/^zeta is still full at .+\.$/)).toBeTruthy();
  });
});

test("+ new skill on an observer tab takes control and opens the editor in one click", async () => {
  const freed = { current: false };
  await withApp("observer", { ...library(true), freed }, async (app) => {
    await app.findByText("no skills found");
    freed.current = true;
    await click(select(app, tag("library.create")));
    for (let turn = 0; turn < 20 && app.container.querySelector(".observer-banner"); turn++) await act(async () => {});
    expect(app.container.querySelector(".observer-banner"), "take control did not succeed").toBeNull();
    expect(app.container.querySelector(".library-editor"), "the editor did not open after take control").not.toBeNull();
  });
});

test("an observer on Connections that takes control from the banner reads again and drops the observer note", async () => {
  // zeta refuses observer reads (-32003); a module that does not read again on the new client keeps the observer note
  const freed = { current: false };
  const roles: string[] = [];
  const list = { revision: "a".repeat(64), data: { items: [{ name: "fixture-user", scope: "user", enabled: true,
    trusted: true, status: "configured", auth: "none", tool_count: 0, config: { transport: "stdio", command: "<redacted>" } }] } };
  await withApp("observer", { path: "/settings/connections", freed, roles, rpc: {
    hello: (params) => ({ result: { protocol_version: "1.2", capabilities: { features: params.features, requests: ["mcp_server_list"] } } }),
    mcp_server_list: () => roles.at(-1) === "observer" ? { error: { code: -32003, message: "observer" } } : { result: list },
  } }, async (app) => {
    expect(await app.findByText("this tab cannot read this while zeta is full.")).toBeTruthy();
    freed.current = true;
    await click(app.getByRole("button", { name: "take control" }));
    for (let turn = 0; turn < 40 && !app.container.textContent?.includes("fixture-user"); turn++) await act(async () => {});
    expect(app.container.querySelector(".observer-banner"), "take control did not succeed").toBeNull();
    expect(app.queryByText(/cannot read this/), "the observer note stayed after take control").toBeNull();
    expect(app.container.textContent, "the connection rows did not load after take control").toContain("fixture-user");
  });
});

test("a typed create draft comes back after the socket drops and reconnects", async () => {
  const sockets: (EventTarget & { close(): void })[] = [];
  await withApp("controller", { ...library(true), sockets: sockets as EventTarget[] }, async (app, writes) => {
    await app.findByText("no skills found");
    await click(select(app, tag("library.create")));
    await change(select(app, '.library-editor input[aria-describedby$="-rules"]'), "fixture-draft");
    await change(select(app, ".library-editor textarea"), "---\nname: fixture-draft\ndescription: typed by hand\n---\nunsaved text\n");
    await act(async () => { sockets.at(-1)!.close(); });
    expect(app.container.querySelector(".library-editor")).toBeNull(); // the module unmounts while zeta is away
    await app.findByText("no skills found", {}, { timeout: 3_000 }).catch(() => undefined);
    const text = await app.findByDisplayValue(/unsaved text/, {}, { timeout: 3_000 });
    expect((text as HTMLTextAreaElement).value).toBe("---\nname: fixture-draft\ndescription: typed by hand\n---\nunsaved text\n");
    expect((select(app, '.library-editor input[aria-describedby$="-rules"]') as HTMLInputElement).value).toBe("fixture-draft");
    expect(writes.filter((write) => write.endsWith("_write"))).toEqual([]);
  });
});

// every Tabs set switches its view in place: the page stays loaded (the socket is not opened again), focus stays on the
// clicked tab, the address names the new view and Back has one more entry. a module page has no chat, so the switch asks
// zeta for no chat state
const tabProject = { project_id: "p_tabs", name: "tabs", path: "/fixture/tabs", session_count: 0, memory_count: 0, inbox: { new: 0, claimed: 0, done: 0 } };
// keyed by the file that renders the Tabs set; the guard below fails when a file renders <Tabs and has no row here
const tabSets: [string, Options, string][] = [
  ["library/LibraryModule.tsx", { ...library(false), rpc: { ...library(false).rpc, agent_profile_catalog: () => ({ result: { revision: "r", data: { items: [] } } }) } }, "/agent-profiles"],
  ["mcp/McpViews.tsx", { path: "/settings/connections", rpc: {
    hello: (params) => ({ result: { protocol_version: "1.2", capabilities: { features: params.features, requests: ["mcp_server_list"] } } }),
    mcp_server_list: () => ({ result: { revision: "a".repeat(64), data: { items: [] } } }),
  } }, "/settings/connections/user"],
  ["projects/ProjectsModule.tsx", { path: "/projects/p_tabs/memory", rpc: { state_projects: () => ({ result: { items: [tabProject], next_cursor: null, as_of_ns: 1 } }) } }, "/projects/p_tabs/inbox"],
  ["settings/SettingsPlace.tsx", { path: "/settings" }, "/settings/accounts"],
  ["telemetry/TelemetryModule.tsx", { path: "/settings/telemetry", rpc: { telemetry_overview: () => ({ error: { code: -32000, message: "fixture: no telemetry" } }) } },
    "/settings/telemetry/sessions"],
];
test("every file that renders <Tabs has a row in the in-place tab table", () => {
  const root = import.meta.dir;
  const found = (readdirSync(root, { recursive: true }) as string[])
    .filter((file) => file.endsWith(".tsx") && !/\.test\.tsx$/.test(file))
    .flatMap((file) => readFileSync(join(root, file), "utf8").split("\n").flatMap((line, index) => /<Tabs\b/.test(line) ? [{ file: file.split(sep).join("/"), at: `${file.split(sep).join("/")}:${index + 1}` }] : []));
  const keys = new Set(tabSets.map(([file]) => file));
  expect({ missing: found.filter(({ file }) => !keys.has(file)).map(({ at }) => at), stale: [...keys].filter((key) => !found.some(({ file }) => file === key)) })
    .toEqual({ missing: [], stale: [] });
});
test.each(tabSets)("%s tabs switch the view in place and keep focus on the clicked tab", async (_name, options, next) => {
  await withApp("controller", options, async (app, _writes, requests) => {
    const tab = () => app.container.querySelector<HTMLAnchorElement>(`.ui-tabs a[href="${next}"]`);
    await waitFor(() => expect(tab()).not.toBeNull());
    const start = requests.length;
    const entries = history.length;
    let navigated = true;
    const seen = (event: Event) => { navigated = !event.defaultPrevented; };
    document.addEventListener("click", seen);
    try {
      tab()!.focus();
      await click(tab()!);
    } finally { document.removeEventListener("click", seen); }
    await waitFor(() => expect(tab()?.getAttribute("aria-current")).toBe("page"));
    for (let turn = 0; turn < 5; turn++) await act(async () => {});
    const current = [...tab()!.closest(".ui-tabs")!.querySelectorAll("a[aria-current]")].map((link) => link.getAttribute("href"));
    expect({ navigated, path: location.pathname, added: history.length - entries, focus: document.activeElement?.getAttribute("href"), current })
      .toEqual({ navigated: false, path: next, added: 1, focus: next, current: [next] });
    expect(requests.slice(start).filter((method) => ["hello", "resume", "new_session", "session_history_and_subscribe", "GET /api/zeta/discovery"].includes(method))).toEqual([]);
  });
});

const requestApprovalChange = async (app: RenderResult) => {
  await click(select(app, tag("composer.auto-approve")));
};

const turnedOn = { result: { revision: `sha256:${"c".repeat(64)}`, settings: { telemetry: { enabled: true, source: "builtin", editable: true } }, settings_malformed: false } };
const staleRevision = { error: { code: -32009, message: "settings.toml changed since the given revision", data: { code: "stale_revision" } } };
const otelMissing = { error: { code: -32602, message: "invalid params", data: { code: "telemetry_unavailable", detail: "OpenTelemetry support is not installed; install zeta[otel]" } } };
test.each([
  ["a stale on", "off", staleRevision, null],
  ["a stale off", "on", staleRevision, null],
  ["an on refused for zeta[otel]", "off", otelMissing, "Zeta said: OpenTelemetry support is not installed; install zeta[otel]"],
] as const)("%s whose reread shows it on elsewhere says so, keeps zeta's reason in Details, shows no receipt, and focuses the switch", async (_name, start, reply, reason) => {
  // the file was turned on elsewhere meanwhile: the update fails, and the reread finds telemetry on at a new revision
  const off = { result: { revision: `sha256:${"a".repeat(64)}`, settings: { telemetry: { enabled: false, source: "off", editable: true } }, settings_malformed: false } };
  const before = start === "on" ? { result: { ...turnedOn.result, revision: `sha256:${"a".repeat(64)}` } } : off;
  const options: Options = { ...homeSettings, rpc: { ...homeSettings.rpc,
    home_settings_get: (_params, requests) => requests.includes("home_settings_update") ? turnedOn : before,
    home_settings_update: () => reply,
  } };
  await withApp("controller", options, async (app, writes) => {
    const toggle = await app.findByRole("switch", { name: "Record telemetry" });
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe(start === "on" ? "true" : "false"));
    await click(toggle);
    if (start === "off") {
      const dialog = await app.findByRole("dialog", { name: "Turn on telemetry?" });
      await click(app.getByRole("checkbox", { name: "I understand this applies to every zeta on this computer." }));
      await click(within(dialog).getByRole("button", { name: "Turn on telemetry" }));
    } else {
      await click(within(await app.findByRole("group", { name: "Turn off telemetry? Recording stops after zeta restarts. What it recorded stays." })).getByRole("button", { name: "Turn off" }));
    }
    await app.findByText("Not changed. It was changed somewhere else. The switch now shows the current setting.");
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    // compare markup: a failing element diff crashes bun
    expect(document.activeElement?.outerHTML).toBe(toggle.outerHTML);
    // this tab wrote nothing: no receipt; the warning that holds whoever turned it on is in Details
    expect(app.queryByText(/^Saved\./)?.textContent ?? null).toBeNull();
    const details = document.querySelector(".tm-setting-details")!;
    expect(details.textContent).toContain("Another zeta install without it will not start until you turn this off.");
    if (reason) expect(details.textContent).toContain(reason);
    expect(app.queryByRole("dialog")).toBeNull();
    expect(writes.filter((write) => write === "home_settings_update")).toHaveLength(1);
  });
});

test("tool approval waits for the turn end and reports the authoritative result", async () => {
  let busy = true;
  const rpc = {
    status: () => ({ result: { state: busy ? "running" : "idle", session: { session_id: "session" } } }),
    set_settings: (params: Record<string, unknown>) => ({ result: { approval_mode: params.approval_mode } }),
  };
  await withApp("controller", { ...docked, rpc }, async (app, writes, _requests, emit) => {
    await requestApprovalChange(app);
    expect(writes).not.toContain("set_settings");
    expect(app.getByText("waiting for the turn to finish…")).toBeTruthy();
    expect(select(app, tag("composer.auto-approve")).getAttribute("aria-checked")).toBe("true");
    busy = false;
    await act(async () => { emit({ jsonrpc: "2.0", method: "event", params: { event: "agent_end", session_id: "session" } }); });
    expect(writes).toContain("set_settings");
    expect(select(app, tag("composer.auto-approve")).getAttribute("aria-checked")).toBe("false");
  });
});

test("tool approval errors leave the old setting and a stale chat never writes", async () => {
  let reads = 0;
  let release!: (result: object) => void;
  const held = new Promise<object>((resolve) => { release = resolve; });
  const settings = { result: { model: "fixture", approval_mode: "allow" } };
  await withApp("controller", { ...docked, extraChat: { ...chat, title: "Other fixture chat", session_id: "other" }, rpc: {
    session_settings: (params) => params.session_id === "session" && ++reads === 3 ? held : settings,
    set_settings: () => ({ error: { code: -32000, message: "fixture refused" } }),
    resume: (params) => ({ result: { session: { session_id: params.session_id } } }),
  } }, async (app, writes) => {
    try {
      await requestApprovalChange(app);
      expect(app.getByText("could not change tool approval; try again")).toBeTruthy();
      expect(select(app, tag("composer.auto-approve")).getAttribute("aria-checked")).toBe("true");
      await click(select(app, tag("composer.auto-approve")));
      expect(app.getByText("saving…")).toBeTruthy();
      await click(select(app, '[aria-haspopup="listbox"]'));
      await click(app.getByRole("option", { name: /Other fixture chat/ }));
      await act(async () => { release(settings); });
      expect(writes.filter((method) => method === "set_settings")).toHaveLength(1);
      expect(select(app, "#page-chat-title").textContent).toBe("Other fixture chat");
      expect(app.queryByText("could not change tool approval; try again")).toBeNull();
    } finally { release(settings); }
  });
});

test("the composer holds the chat's modes and model; the header and sidebar have no mode controls", async () => {
  await withApp("controller", { attached: true, rpc: { session_settings: () => ({ result: { model: "fixture-model", approval_mode: "allow" } }) } }, async (app) => {
    const modes = select(app, '[data-part="composer"] [data-part="composer-modes"]');
    expect(modes.querySelector(tag("composer.create-mode"))?.getAttribute("role")).toBe("switch");
    expect(modes.querySelector(tag("composer.auto-approve"))?.getAttribute("aria-checked")).toBe("true");
    expect(modes.querySelector('[data-part="composer-model"]')?.textContent).toBe("fixture-model");
    expect(app.container.querySelector(".chat-header [aria-pressed], .chat-header .approval-mode, .create-split button")).toBeNull();
  });
});

test("a server that forces tool approval holds the composer switch off and says why", async () => {
  await withApp("controller", { attached: true, page: { approval_mode: "ask" }, rpc: { session_settings: () => ({ result: { model: "fixture-model", approval_mode: "ask" } }) } }, async (app, writes) => {
    const toggle = select(app, tag("composer.auto-approve"));
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(disabled(toggle)).toBe(true);
    expect(toggle.getAttribute("title")).toBe("this server requires tool approval");
    await click(toggle);
    expect(writes).not.toContain("set_settings");
  });
});

test("a new chat's composer shows zeta's default model", async () => {
  await withApp("controller", { rpc: { state_settings: () => ({ result: { model: "default-model", provider: null, approval_mode: null, max_depth: 1 } }) } }, async (app) => {
    expect((await app.findByText("default-model", { selector: '[data-part="composer-model"]' })).textContent).toBe("default-model");
  });
});

test.each([["allow", "ask"], ["ask", "allow"]] as const)("an observer shows the chat's own modes and model (server %s, session %s)", async (server, session) => {
  await withApp("observer", { attached: true, page: { approval_mode: server }, rpc: { session_settings: () => ({ result: { model: "chat-model", approval_mode: session } }) } }, async (app) => {
    expect(select(app, tag("composer.auto-approve")).getAttribute("aria-checked")).toBe("false");
    expect(select(app, '[data-part="composer-model"]').textContent).toBe("chat-model");
  });
});

// zeta answers an observer's session_settings only for a chat it has open: for any other chat the model and mode are
// unknown, so the composer shows neither (zeta's state_settings default would be some other chat's settings)
test("an observer on a chat zeta does not have open shows no model and no auto-approve state", async () => {
  const notOpen = { error: { code: -32003, message: "no view of that session" } };
  await withApp("observer", { attached: true, page: { approval_mode: "allow" }, rpc: { session_settings: () => notOpen, state_settings: () => ({ result: { model: "default-model", provider: null, approval_mode: "allow", max_depth: 1 } }) } }, async (app, _writes, requests) => {
    await waitFor(() => expect(requests).toContain("session_settings"));
    await act(async () => {});
    expect(app.container.querySelector('[data-part="composer-modes"]'), "the observer's composer bar did not render").not.toBeNull();
    expect(app.container.querySelector('[data-part="composer-model"]')?.textContent ?? null).toBeNull();
    expect(app.container.querySelector(tag("composer.auto-approve"))?.getAttribute("aria-checked") ?? null).toBeNull();
  });
});

test("a create mode failure that cannot be retried shows once on a docked page", async () => {
  const expired = { error: { code: -32005, message: "refresh failed", data: { reason: "MCP HTTP 404: Session not found" } } };
  await withApp("controller", { ...docked, rpc: { mcp_refresh_tools: () => expired },
    http: (path, method) => method === "POST" && path.endsWith("/create-mode") ? Response.json({ create_mode: true }) : undefined }, async (app) => {
    await click(select(app, tag("composer.create-mode")));
    expect(app.getAllByText(/restart zeta serve/)).toHaveLength(1);
    expect(app.getByText(/restart zeta serve/).closest('[role="alert"]')?.hasAttribute("hidden")).toBe(false);
  });
});

// the "controller, chat controlled elsewhere" column: another tab holds this chat (zeta refuses `resume` with
// -32014 session_controlled), so this tab reads it live: chat-scoped surfaces say why they are off, tab-level ones work
describe("controller, chat controlled elsewhere", () => {
const realWait = controlledRetry.wait;
beforeEach(() => { controlledRetry.wait = async () => {}; });
afterEach(() => { controlledRetry.wait = realWait; });
const controlledReason = "this chat is open or kept running in another tab. write there, or start a new chat here.";
const notice = "this chat is open or kept running in another tab. you can read it here.";
const refusal = { error: { code: -32014, message: "session is controlled by another client", data: { code: "session_controlled", session_id: "session" } } };
const heldElsewhere = (extra: Options = {}): Options => ({ attached: true, ...extra, rpc: { ...extra.rpc, resume: () => refusal } });
const pendingApproval = { joined: { messages: [userMessage], status: { state: "tool", session: { session_id: "session" }, pending_approvals: [{ request_id: "waiting", delegated: false, tool_call: { id: "tool", name: "fixture", arguments: {} } }] } } };
const chatWrites = (writes: string[]) => writes.filter((write) => write !== "resume");
const chatOff = (selector: string, reason = controlledReason) => async (app: RenderResult, writes: string[]) => {
  const control = select(app, selector);
  expect(disabled(control)).toBe(true);
  expect(control.getAttribute("title") ?? document.getElementById(control.getAttribute("aria-describedby") ?? "")?.textContent ?? app.container.textContent).toContain(reason);
  await click(control);
  expect(chatWrites(writes)).toEqual([]);
};
test.each([
  ["composer.send", heldElsewhere({ joined: { messages: [userMessage] } }), async (app: RenderResult, writes: string[]) => {
    expect(app.container.querySelector(`button${tag("composer.send")}`)).toBeNull();
    const field = select(app, '[data-part="composer"] textarea');
    expect(field.getAttribute("placeholder")).toBe("read-only");
    await keydown(field, "Enter");
    expect(chatWrites(writes)).toEqual([]);
  }],
  ["approval.approve", heldElsewhere(pendingApproval), chatOff('[data-part="approval"] button[data-action="approve"]', "approve it in the tab that has this chat.")],
  ["composer.auto-approve", heldElsewhere(), chatOff(tag("composer.auto-approve"))],
  ["composer.create-mode", heldElsewhere(), chatOff(tag("composer.create-mode"))],
  ["page.chat", heldElsewhere({ page: { layout: { blocks: [{ type: "list", title: "Books", collection: "books" }] } } }), async (app: RenderResult, writes: string[]) => {
    expect(app.queryByText("Ask the chat", { selector: "button", exact: true })).toBeNull();
    expect(chatWrites(writes)).toEqual([]);
  }],
  // the holder tab would never see a new title, so only the holder renames this chat
  // agent spawn, cancel and send write to this chat too, so they wait for the holder
  ["agents.spawn, agents.cancel and agents.send", heldElsewhere(agentOptions(["child_run_spawn", "child_run_cancel", "child_run_send"], "idle")), async (app: RenderResult, writes: string[]) => {
    await openAgents(app);
    const spawn = app.getByRole("button", { name: "+ spawn agent" });
    expect(disabled(spawn)).toBe(true);
    await click(spawn);
    await click(await app.findByRole("button", { name: "fixture-profile fixture task idle" }));
    const cancel = await app.findByRole("button", { name: "cancel run" });
    expect(disabled(cancel)).toBe(true);
    await click(cancel);
    expect(document.querySelector(".confirmation-actions :is(.ui-button-primary, .ui-button-danger)") === null, "review opened").toBe(true);
    await change(await app.findByRole("textbox", { name: "message fixture-profile" }), "fixture follow-up");
    expect(disabled(select(app, tag("agents.send")))).toBe(true);
    expect(app.getAllByText(controlledReason).length).toBeGreaterThan(0);
    expect(chatWrites(writes)).toEqual([]);
  }],
  ["header.rename and sidebar.rename", heldElsewhere(), async (app: RenderResult, writes: string[]) => {
    const title = select(app, tag("header.rename"));
    expect(title.getAttribute("role")).toBeNull();
    await click(title);
    await keydown(window, "F2");
    expect(app.container.querySelector(".chat-title-edit")).toBeNull();
    // the refusal is said inline, in the notice, not only in a tooltip
    // StableText keeps every notice text as an aria-hidden copy: match only the shown one
    expect(app.getByText("rename this chat in the tab that has it open.", { ignore: '[aria-hidden="true"]' })).toBeTruthy();
    expect(app.container.querySelector(`[data-chat-id="session"] ${tag("sidebar.rename")}`)).toBeNull();
    expect(chatWrites(writes)).toEqual([]);
  }],
  // a stored chat whose title comes from first_title differs from its zeta name: only a holder would PATCH it
  ["no title or state record from a reading tab", heldElsewhere({ chat: { ...chat, title: null, first_title: "first fixture", titled_by_user: false } }), async (_app: RenderResult, writes: string[]) => {
    expect(chatWrites(writes)).toEqual([]);
  }],
  ["shell.new-chat (tab-level)", heldElsewhere(), async (app: RenderResult, writes: string[]) => {
    const control = select(app, tag("shell.new-chat"));
    expect(disabled(control)).toBe(false);
    await click(control);
    didWrite(writes, "new_session");
  }],
] as const)("%s", async (_id, options, check) => {
  await withApp("controller", options, async (app, writes, requests) => {
    await app.findByText(notice, {}, { timeout: 3000 });
    // the bounded retry for the reload race, then a read-only join: never a 5th resume, no page binding after that
    expect(writes.filter((write) => write === "resume")).toHaveLength(4);
    expect(requests).toContain("session_history_and_subscribe");
    // zeta answers session_settings only to the holder: no failing call, and no model label
    expect(requests).not.toContain("session_settings");
    expect(app.container.querySelector('[data-part="composer-model"]')).toBeNull();
    await check(app, writes);
  });
});

test("try again shows it is trying, then says the chat is still held", async () => {
  let release = () => {};
  const resume = (_params: Record<string, unknown>, requests: readonly string[]) => requests.filter((method) => method === "resume").length !== 5
    ? refusal : new Promise<object>((done) => { release = () => done(refusal); });
  await withApp("controller", { attached: true, rpc: { resume } }, async (app, writes) => {
    await app.findByText(notice, {}, { timeout: 3000 });
    expect(select(app, ".chat-held-notice .chat-held-actions").textContent, "the held banner's ways on, in sentence case").toBe("New chatTry againTrying…");
    await click(app.getByRole("button", { name: "Try again" }));
    const pending = app.getByRole("button", { name: "Trying…" });
    expect(pending.getAttribute("aria-disabled")).toBe("true");
    await click(pending);
    expect(writes.filter((write) => write === "resume")).toHaveLength(5);
    await act(async () => release());
    await app.findByText("still open or kept running in another tab. you can read it here.", { ignore: '[aria-hidden="true"]' }, { timeout: 3000 });
    expect(app.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(writes.filter((write) => write === "resume")).toHaveLength(8);
  });
});

test("a default attach whose newest chat is held elsewhere shows the new-chat box without retrying and makes no chat", async () => {
  await withApp("controller", { chat, rpc: { resume: () => refusal } }, async (app, writes) => {
    await waitFor(() => select(app, ".empty-chat"));
    for (let turn = 0; turn < 20; turn++) await act(async () => {});
    // one refused resume, and no new_session: the chat is made on the first send
    expect(writes).toEqual(["resume"]);
    expect(app.queryByText(notice)).toBeNull();
  });
});
});

// ux M-A: while zeta answers a New chat, the kept chat's composer is held read-only with a visible "opening chat…" and
// send shown off, so nothing typed is hidden or lost; refused, it is editable again with its draft
test("a pending swap holds the kept chat's composer read-only and says so; a refusal gives it back with its draft", async () => {
  let answer!: (value: object) => void;
  const held = new Promise<object>((resolve) => { answer = resolve; });
  await withApp("controller", { attached: true, extraChat: { ...chat, session_id: "parked", title: "Parked chat" }, rpc: {
    new_session: () => held as never,
    status: () => ({ result: { session: { session_id: "session" }, state: "idle", parked_sessions: [{ session_id: "parked", state: "running", pending_approvals: 0 }] } }),
  } }, async (app) => {
    await change(select(app, '[data-part="composer"] textarea'), "my draft");
    await click(select(app, tag("shell.new-chat")));
    const composer = await waitFor(() => select(app, '[data-part="composer"][data-held]'));
    expect(composer.querySelector('[data-part="composer-reason"]')?.textContent, "no visible opening label").toBe("opening chat…");
    expect((composer.querySelector("textarea") as HTMLTextAreaElement).readOnly, "typing is accepted during the swap").toBe(true);
    expect(disabled(composer.querySelector<HTMLElement>('[data-part="composer-submit"]')!), "send does not show as off").toBe(true);
    // the user goes on typing in the held composer (ux m-m: the hold's end replaced the field and dropped focus to <body>)
    const heldField = composer.querySelector("textarea") as HTMLTextAreaElement;
    heldField.focus();
    heldField.setSelectionRange(2, 5);
    await act(async () => { answer({ error: { code: -32004, message: "parked limit", data: { reason: "parked_limit", parked: ["parked"] } } }); });
    await waitFor(() => select(app, ".limit-notice"), { timeout: 4000 });
    const field = select(app, '[data-part="composer"] textarea') as HTMLTextAreaElement;
    expect(app.container.querySelector('[data-part="composer"][data-held]'), "the composer stays held after the refusal").toBeNull();
    expect(field.readOnly).toBe(false);
    expect(field.value, "the draft was lost").toBe("my draft");
    expect(document.activeElement === field, "focus left the composer when the hold ended").toBe(true);
    expect([field.selectionStart, field.selectionEnd], "the caret moved").toEqual([2, 5]);
  });
});

// the one composer focus rule (keyboard.ts: returnFocusToComposer, userTyping), in both composers: through a hold, a
// refused or successful swap and a stop, focus ends in the shown chat's composer, and keys typed there land.
// (ux #337: vim lost focus to the notice at a hold, v-1; plain lost it after a successful held swap, f-1)
describe("composer focus through holds, swaps and stops", () => {
  const parkedLimit = { error: { code: -32004, message: "parked limit", data: { reason: "parked_limit", parked: ["parked"] } } };
  const opened = { result: { session: { session_id: "fresh" } } };
  // answer: zeta answers every pending new_session, and later ones the same (a refused swap is asked twice) until a stop.
  // stop: the user clicks "stop … and open new chat" (again, until this tab has seen the parked chat in status)
  type Steps = { answer: (value: object) => Promise<void>; stop: () => Promise<void>; focusField: () => Promise<void>; typeHeld: () => Promise<void> };
  const events: Array<[string, (app: RenderResult, steps: Steps) => Promise<void>]> = [
    ["refused swap", async (app, { answer, focusField, typeHeld }) => {
      await click(select(app, tag("shell.new-chat")));
      await waitFor(() => select(app, '[data-part="composer"][data-held]'));
      await focusField();
      await typeHeld();
      await answer(parkedLimit);
      await waitFor(() => select(app, ".limit-notice"), { timeout: 4000 });
    }],
    ["hold start and end during the stop wait", async (app, { answer, stop, focusField, typeHeld }) => {
      await click(select(app, tag("shell.new-chat")));
      await answer(parkedLimit);
      await stop();
      // the user clicks back into the composer and types through the stop and the repeated swap
      await focusField();
      await waitFor(() => select(app, '[data-part="composer"][data-held]'), { timeout: 4000 });
      await typeHeld();
      await answer(parkedLimit);
    }],
    ["successful held swap", async (app, { answer, focusField, typeHeld }) => {
      await click(select(app, tag("shell.new-chat")));
      await waitFor(() => select(app, '[data-part="composer"][data-held]'));
      await focusField();
      await typeHeld();
      await answer(opened);
    }],
    ["stop and switch", async (app, { answer, stop }) => {
      await click(select(app, tag("shell.new-chat")));
      await answer(parkedLimit);
      await stop();
      await waitFor(() => select(app, '[data-part="composer"][data-held]'), { timeout: 4000 });
      await answer(opened);
    }],
  ];
  test.each((["plain", "vim"] as const).flatMap((composer) => events.map(([event, run]) => [composer, event, run] as const)))("%s composer, %s", async (composer, _event, run) => {
    const answers: Array<(value: object) => void> = [];
    let standing: object | null = null;
    await withApp("controller", { vim: composer === "vim", attached: true, extraChat: { ...chat, session_id: "parked", title: "Parked chat" }, rpc: {
      new_session: () => standing ?? new Promise<object>((resolve) => { answers.push(resolve); }) as never,
      // the stopped chat closed: it is no longer parked
      status: (_params, requests) => ({ result: { session: { session_id: "session" }, state: "idle", parked_sessions: requests.includes("abort") ? [] : [{ session_id: "parked", state: "running", pending_approvals: 0 }] } }),
    } }, async (app, _writes, requests) => {
      const fieldSelector = composer === "vim" ? '[data-part="composer"] .cm-content' : '[data-part="composer"] textarea';
      const field = () => select(app, fieldSelector);
      const text = () => composer === "vim" ? [...app.container.querySelectorAll('[data-part="composer"] .cm-line')].map((line) => line.textContent).join("\n") : (field() as HTMLTextAreaElement).value;
      // one key at the focused element: plain types "k", vim (insert mode) adds a line with shift+enter
      const type = () => act(async () => {
        const at = document.activeElement!;
        if (composer === "vim") fireEvent.keyDown(at, { key: "Enter", shiftKey: true });
        else if (at instanceof HTMLTextAreaElement && !at.readOnly) fireEvent.change(at, { target: { value: `${at.value}k` } });
      });
      await waitFor(() => field(), { timeout: 4000 });
      const steps: Steps = {
        answer: async (value) => { await waitFor(() => expect(answers.length).toBeGreaterThan(0), { timeout: 4000 }); standing = value; await act(async () => answers.splice(0).forEach((resolve) => resolve(value))); },
        stop: async () => {
          await waitFor(() => select(app, tag("busy.retry")), { timeout: 4000 });
          standing = null;
          for (let turn = 0; turn < 40 && !requests.includes("abort"); turn++) {
            const button = app.container.querySelector<HTMLElement>(tag("busy.retry"));
            if (button) { button.focus(); await click(button); }
            await act(() => new Promise((resolve) => setTimeout(resolve, 100)));
          }
          expect(requests, "the stop did not start").toContain("abort");
        },
        focusField: async () => { await act(async () => field().focus()); },
        typeHeld: async () => {
          expect(document.activeElement === field(), "focus left the held composer").toBe(true);
          // happy dom keeps focus on an element that stops being editable; a browser drops it to <body> (ux v-1)
          expect(field().getAttribute("contenteditable"), "the held editor cannot keep focus").not.toBe("false");
          const before = text();
          await type();
          expect(text(), "a key typed while held changed the draft").toBe(before);
        },
      };
      await run(app, steps);
      await waitFor(() => expect(field().closest('[data-part="composer"]')?.getAttribute("data-state")).not.toBe("read-only"), { timeout: 4000 });
      expect(document.activeElement === field(), `focus is on ${document.activeElement?.tagName}.${document.activeElement?.className}, not the shown composer`).toBe(true);
      const before = text();
      await type();
      expect(text(), "a key typed in the editable composer was lost").not.toBe(before);
    });
  }, 20000);
});

test("a slash command refused during a turn gives its exact text back, but never over newer typing", async () => {
  const replies: ((value: object) => void)[] = [];
  const rpc = {
    hello: (params: Record<string, unknown>) => ({ result: { protocol_version: "1.2", capabilities: { features: params.features, requests: ["slash_list", "slash_run"] } } }),
    slash_list: () => ({ result: { commands: [] } }),
    slash_run: () => new Promise<object>((resolve) => replies.push(resolve)),
  };
  const busy = { error: { code: -32010, message: "a turn is already running" } };
  await withApp("controller", { attached: true, rpc }, async (app, writes) => {
    const field = () => select(app, '[data-part="composer"] textarea') as HTMLTextAreaElement;
    const typed = "/review look at the parser,\n  then the tests";
    await change(field(), typed);
    await keydown(field(), "Enter");
    expect(field().value).toBe("");
    await act(async () => { replies.shift()!(busy); });
    await waitFor(() => expect(field().value).toBe(typed));
    expect(app.getByText("a turn is already running")).toBeTruthy();

    await keydown(field(), "Enter");
    expect(field().value).toBe("");
    await change(field(), "newer text");
    await act(async () => { replies.shift()!(busy); });
    expect(field().value).toBe("newer text");
    expect(writes.filter((write) => write === "slash_run")).toHaveLength(2);
    expect(writes).not.toContain("send");
  });
});

// zeta f5efa62d background_task_row: elapsed_seconds is zeta's count as of the read; cancelable while the task runs
const task = (id: string, fields: object) => ({ id, command: `sleep ${id}`, status: "running", elapsed_seconds: 65, cancelable: true, ...fields });
const taskEvent = { jsonrpc: "2.0", method: "event", params: { event: "background_task_updated", session_id: "session", task: task("600", {}) } };
const tasksChip = (app: RenderResult) => app.queryByRole("button", { name: /running in the background$/ });

test("the chat header counts running background tasks and its list cancels one: the row then reads canceled", async () => {
  const lists: Record<string, unknown>[] = [];
  const cancels: Record<string, unknown>[] = [];
  let tasks: object[] = [];
  const rpc: Options["rpc"] = {
    run_work_list: (params) => { lists.push(params); return { result: { tasks, todo: [] } }; },
    background_task_cancel: (params) => {
      cancels.push(params);
      tasks = [task("600", { status: "killed", elapsed_seconds: 70, cancelable: false, exit_code: -15 }), tasks[1]!];
      return { result: { task: tasks[0] } };
    },
  };
  await withApp("controller", { attached: true, rpc }, async (app, writes, _requests, emit) => {
    await waitFor(() => expect(lists).toEqual([{ session_id: "session" }]));
    expect(tasksChip(app)?.textContent ?? null).toBeNull();
    // a task started: zeta's background_task_updated rereads the list
    tasks = [task("600", {}), task("1", { status: "exited", elapsed_seconds: 1, cancelable: false, exit_code: 0 })];
    await act(async () => { emit(taskEvent); });
    const chip = await waitFor(() => { const found = tasksChip(app); expect(found).not.toBeNull(); return found!; });
    expect([chip.textContent, chip.getAttribute("aria-label")]).toEqual(["1 task", "1 task running in the background"]);
    // the event feeds the list only: the transcript shows no row for it
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(select(app, '[data-part="timeline"]').textContent).not.toContain("background_task_updated");
    await click(chip);
    const dialog = await app.findByRole("dialog", { name: "Background tasks in this chat" });
    const rows = () => [...dialog.querySelectorAll("li")].map((row) => [row.querySelector("code")?.textContent, row.querySelector(".chat-tasks-meta")?.textContent, row.querySelector("button")?.textContent ?? null]);
    expect(rows()).toEqual([["sleep 600", "running · 1m 5s", "cancel"], ["sleep 1", "done · 1s", null]]);
    await click(within(dialog).getByRole("button", { name: "cancel sleep 600" }));
    expect(cancels).toEqual([{ session_id: "session", task_id: "600" }]);
    await waitFor(() => expect(rows()).toEqual([["sleep 600", "canceled · 1m 10s", null], ["sleep 1", "done · 1s", null]]));
    // nothing runs now: the chip goes, the open list stays
    expect(tasksChip(app)?.textContent ?? null).toBeNull();
    expect(writes.filter((write) => write === "background_task_cancel")).toHaveLength(1);
    // the cancel button and the chip are gone: focus stays in the list, then returns to the header, never the body
    await waitFor(() => expect(document.activeElement?.textContent).toBe("Background tasks in this chat"));
    await click(within(dialog).getByRole("button", { name: "Close" }));
    expect(document.activeElement?.textContent).toBe("Agents");
  });
});

test("a failed background task read is read again when the turn ends, so the chip comes back", async () => {
  let reads = 0;
  const rpc: Options["rpc"] = { run_work_list: () => ++reads === 1 ? { error: { code: -32004, message: "fixture busy" } } : { result: { tasks: [task("600", {})], todo: [] } } };
  await withApp("controller", { attached: true, rpc }, async (app, _writes, _requests, emit) => {
    await waitFor(() => expect(reads).toBe(1));
    await act(async () => {});
    expect(tasksChip(app)?.textContent ?? null).toBeNull();
    await act(async () => { emit({ jsonrpc: "2.0", method: "event", params: { event: "agent_end", session_id: "session" } }); });
    await waitFor(() => expect(tasksChip(app)?.textContent ?? null).toBe("1 task"));
    expect(reads).toBe(2);
  });
});

const fullTasks: Options["rpc"] = { run_work_list: () => ({ result: { tasks: [task("600", {})], todo: [] } }) };

test("an observer tab never lists background tasks: no chip, no cancel, no run_work request", async () => {
  await withApp("observer", { attached: true, rpc: fullTasks }, async (app, _writes, requests, emit) => {
    await act(async () => { emit(taskEvent); });
    await act(async () => {});
    expect([tasksChip(app)?.textContent ?? null, app.queryByRole("button", { name: /^cancel sleep/ })?.textContent ?? null, requests.filter((method) => method === "run_work_list")]).toEqual([null, null, []]);
  });
});

test("a zeta without run_work shows no background task chip and is never asked for the list", async () => {
  const rpc: Options["rpc"] = { ...fullTasks,
    hello: (params) => ({ result: { protocol_version: "1.2", capabilities: { features: (params.features as string[]).filter((name) => name !== "run_work") } } }) };
  await withApp("controller", { attached: true, rpc }, async (app, _writes, requests, emit) => {
    await app.findByRole("button", { name: "Agents" });
    await act(async () => { emit(taskEvent); });
    await act(async () => {});
    expect([tasksChip(app)?.textContent ?? null, requests.filter((method) => method === "run_work_list")]).toEqual([null, []]);
  });
});

describe("branch from a user message", () => {
  const transcript = (app: RenderResult) => app.container.querySelector(".transcript")!.textContent ?? "";
  test("forks at the message, reloads the transcript, says files are not changed, and switching back restores it", async () => {
    const { server, options } = branchChat();
    await withApp("controller", options, async (app, writes) => {
      const control = await branchFrom(app, "first question");
      expect(control?.textContent).toBe("branch from here");
      expect(chip(app)).toBeNull();
      await click(control!);
      expect(server.calls).toEqual([{ method: "fork_message", params: { session_id: "session", message_id: "u1" } }]);
      await waitFor(() => expect(transcript(app)).not.toContain("second question"));
      expect(transcript(app)).toContain("first question");
      expect(chip(app)?.getAttribute("aria-label")).toBe("branch 2 of 2");
      expect(app.getByText("new branch continues after this message · files are not changed").getAttribute("role")).toBe("status");
      const field = select(app, '[data-part="composer-field"] textarea') as HTMLTextAreaElement;
      await waitFor(() => expect(document.activeElement).toBe(field));
      expect(field.value).toBe("");
      expect(app.container.textContent).not.toContain("edit");

      await click(chip(app)!);
      expect(chip(app)!.getAttribute("aria-expanded")).toBe("true");
      const listed = [...app.container.querySelectorAll(".branch-list button")].map((row) => [row.textContent, row.getAttribute("aria-current")]);
      expect(listed).toEqual([["branch 1second question", null], ["branch 2first question", "true"]]);
      await click(select(app, '.branch-list button:not([aria-current])'));
      expect(server.calls.at(-1)).toEqual({ method: "switch_branch", params: { session_id: "session", head_id: "leaf-1" } });
      await waitFor(() => expect(transcript(app)).toContain("second reply"));
      expect(chip(app)?.getAttribute("aria-label")).toBe("branch 1 of 2");
      expect(app.container.querySelector(".branch-list")).toBeNull();
      expect(document.activeElement).toBe(chip(app));
      // zeta re-anchored branch 1 under a new id and lists it last; achilles keeps its number
      expect(server.heads.map((head) => head.id)).toEqual(["leaf-3", "leaf-4"]);
      await click(chip(app)!);
      expect([...app.container.querySelectorAll(".branch-list button")].map((row) => [row.textContent, row.getAttribute("aria-current")])).toEqual([["branch 1second question", "true"], ["branch 2first question", null]]);
      expect(writes.filter((write) => write === "fork_message" || write === "switch_branch")).toEqual(["fork_message", "switch_branch"]);
    });
  });

  test("another tab of this browser that moves the chat to another branch reloads this tab's transcript and chip", async () => {
    const { server, options } = branchChat();
    await withApp("controller", options, async (app) => {
      await app.findByText("second question", { selector: ".transcript *" });
      server.forked = true;
      server.heads.push({ id: "leaf-9", label: "first question", forked: true });
      const other = new BroadcastChannel("achilles:branches");
      try {
        other.postMessage("someone-else");
        other.postMessage("session");
        await waitFor(() => expect(transcript(app)).not.toContain("second question"));
        await waitFor(() => expect(chip(app)?.getAttribute("aria-label")).toBe("branch 2 of 2"));
      } finally { other.close(); }
      expect(server.calls).toEqual([]);
    });
  });

  test("a message sent from this tab reads its entry id from zeta again before it forks", async () => {
    const { server, options } = branchChat();
    let saved = false;
    const rpc = { ...options.rpc!, session_history_and_subscribe: () => ({ result: { messages: saved ? [...branchRows.slice(0, 2), { ...branchRows[2], delivery_id: "d1" }] : branchRows.slice(0, 2), next_before: null, status: { session: { session_id: "session" }, state: "idle" } } }) };
    await withApp("controller", { ...options, rpc }, async (app, _writes, _requests, emit) => {
      await app.findByText("first reply", { selector: ".transcript *" });
      await act(async () => { emit({ jsonrpc: "2.0", method: "event", params: { event: "user_message", session_id: "session", text: "second question", mode: "send", delivery_id: "d1" } }); });
      saved = true;
      await click((await branchFrom(app, "second question"))!);
      await waitFor(() => expect(server.calls).toEqual([{ method: "fork_message", params: { session_id: "session", message_id: "u2" } }]));
    });
  });

  test("a running turn holds both actions with a reason and sends nothing", async () => {
    const { server, options } = branchChat({ branched: true, status: { session: { session_id: "session" }, state: "running" } });
    await withApp("controller", options, async (app, writes) => {
      const control = await branchFrom(app, "first question");
      expect(disabled(control!)).toBe(true);
      expect(control!.getAttribute("title")).toBe("wait for this turn to finish.");
      await click(control!);
      await waitFor(() => expect(chip(app)?.getAttribute("aria-label")).toBe("branch 2 of 2"));
      await click(chip(app)!);
      const other = select(app, '.branch-list button:not([aria-current])');
      expect(disabled(other)).toBe(true);
      expect(app.getByText("wait for this turn to finish.")).toBeTruthy();
      await click(other);
      expect(server.calls).toEqual([]);
      expect(writes.filter((write) => write === "fork_message" || write === "switch_branch")).toEqual([]);
    });
  });

  test("a zeta that does not list fork_message shows no branch action", async () => {
    const { options } = branchChat();
    const { hello: _, ...rpc } = options.rpc!;
    await withApp("controller", { ...options, rpc }, async (app) => {
      const bubble = await app.findByText("first question", { selector: ".transcript *" });
      expect(bubble.closest(".user-turn")?.querySelector(tag("chat.branch-from")) ?? null).toBeNull();
      expect(chip(app)).toBeNull();
    });
  });
});

// A10: under 1280 px (Happy DOM's 1024 px window) the docked page chat is a sheet. the first send of a fresh page chat
// creates its zeta session; the sheet the user opened to type it stays open, with focus in the composer.
test("the first message of a fresh page chat keeps the narrow page chat sheet open", async () => {
  expect(matchMedia("(width < 1280px)").matches).toBe(true);
  await withApp("controller", { tool: insert, page: { unsupported_format: "this page has no compiled revision" } }, async (app, writes) => {
    await click(select(app, ".page-chat-bar"));
    const sheet = select(app, "#page-chat-sheet");
    expect(sheet.getAttribute("role")).toBe("dialog");
    const field = select(app, '[data-part="composer-field"] textarea');
    await act(async () => { field.focus(); });
    await change(field, "first fixture message");
    await act(async () => { fireEvent.submit(field.closest("form")!); });
    await waitFor(() => didWrite(writes, "send"));
    for (let turn = 0; turn < 10; turn++) await act(async () => {});
    expect(app.container.querySelector(".page-chat-sheet-closed") === null, "the first send closed the page chat sheet").toBe(true);
    expect(select(app, "#page-chat-sheet").getAttribute("role")).toBe("dialog");
    expect(document.activeElement?.closest("#page-chat-sheet #message-composer") ?? null, `focus: ${document.activeElement?.outerHTML.slice(0, 120)}`).not.toBeNull();
  });
});

test("the palette and the shortcuts sheet close on Esc and on a scrim click, and focus returns to the opener each time", async () => {
  // the shell returns focus only to a control on screen; Happy DOM has no layout, so every element gets a small box here
  const rect = spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => new DOMRect(1, 1, 10, 10));
  try { await withApp("controller", { attached: true }, async (app) => {
    const opener = select(app, ".palette-button") as HTMLElement;
    const open = { palette: () => click(opener), shortcuts: () => act(async () => { fireEvent.keyDown(opener, { key: "?" }); }) };
    const ways = { escape: () => act(async () => { fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" }); }),
      scrim: (dialog: HTMLDialogElement) => act(async () => { fireEvent.pointerDown(dialog); fireEvent.click(dialog); }) };
    const seen: string[] = [];
    for (const [name, show] of Object.entries(open)) for (const [way, close] of Object.entries(ways)) {
      opener.focus();
      await show();
      const dialog = [...document.querySelectorAll("dialog")].find((node) => node.open)!;
      // focus sits inside the open dialog, as in a browser
      dialog.querySelector<HTMLElement>("input, button")!.focus();
      await close(dialog);
      seen.push(`${name} ${way}: ${[...document.querySelectorAll("dialog")].some((node) => node.open) ? "open" : "closed"}, focus ${document.activeElement === opener ? "opener" : document.activeElement?.tagName}`);
    }
    expect(seen).toEqual(Object.keys(open).flatMap((name) => Object.keys(ways).map((way) => `${name} ${way}: closed, focus opener`)));
  }); } finally { rect.mockRestore(); }
});

// U7: the chat surface frame, its title, and the narrow drawer
test("a chat that is still attaching shows the header bar, a transcript skeleton, and the composer frame", async () => {
  await withApp("controller", { attached: true, rpc: { resume: () => new Promise(() => {}) } }, async (app) => {
    expect(app.getByText("loading chat…")).toBeTruthy();
    expect(app.container.querySelector(".shell-header > .chat-header"), "header bar").not.toBeNull();
    expect(app.container.querySelector(".transcript .module-skeleton"), "transcript skeleton").not.toBeNull();
    expect(app.container.querySelector('.page-chat-surface > [data-part="composer"]'), "composer frame").not.toBeNull();
  });
});

test("the chat title is a rename button named for its action and sized to its text; the actions still start with Agents", async () => {
  const style = document.createElement("style");
  style.textContent = await Bun.file(new URL("./shell.css", import.meta.url)).text();
  document.head.append(style);
  try {
    await withApp("controller", { attached: true }, async (app) => {
      const title = app.getByRole("button", { name: "Rename chat: Fixture chat" });
      expect(title.tagName).toBe("BUTTON");
      expect(title.textContent).toBe("Fixture chat");
      expect(getComputedStyle(title).flexGrow).toBe("0");
      // BackgroundTasks falls back to the first header action on close
      expect(app.container.querySelector(".chat-header .chat-actions > button")?.textContent).toBe("Agents");
      await click(title);
      expect(app.container.querySelector(".chat-title-edit")).not.toBeNull();
    });
  } finally { style.remove(); }
});

test("at 390 opening the drawer focuses its close button, not a text field", async () => {
  const happyDOM = (window as unknown as { happyDOM: { setViewport(size: { width: number; height: number }): void } }).happyDOM;
  const viewport = { width: innerWidth, height: innerHeight };
  happyDOM.setViewport({ width: 390, height: 844 });
  // happy-dom answers false for a comma-separated media list; a browser matches when any part matches
  const nativeMatch = window.matchMedia;
  window.matchMedia = (query: string) => {
    const result = nativeMatch.call(window, query);
    return Object.defineProperty(result, "matches", { value: query.split(",").some((part) => nativeMatch.call(window, part.trim()).matches) });
  };
  try {
    await withApp("controller", { attached: true }, async (app) => {
      expect(app.container.querySelector("#surface-sidebar")?.getAttribute("aria-label")).toBe("navigation menu");
      await click(app.getByRole("button", { name: "open menu" }));
      await act(async () => { await new Promise((resolve) => requestAnimationFrame(resolve)); });
      const focused = document.activeElement;
      expect(focused?.matches("input, textarea, [contenteditable]"), `focus: ${focused?.outerHTML.slice(0, 120)}`).toBe(false);
      expect(focused?.getAttribute("aria-label"), `focus: ${focused?.outerHTML.slice(0, 160)}; narrow ${matchMedia("(max-width: 760px)").matches}`).toBe("close navigation");
    });
  } finally {
    window.matchMedia = nativeMatch;
    happyDOM.setViewport(viewport);
  }
});

// ux U7 M1: a chat picked in the sidebar used to leave the shown chat's title and transcript up until the new one loaded
test("switching chats clears the shown chat at once to the loading frame, with the opening chat's title and crumb", async () => {
  const other = { ...chat, session_id: "other", title: "Other fixture chat", updated_at: "2026-01-02" };
  await withApp("controller", { attached: true, extraChat: other, joined: { messages: [userMessage] }, rpc: {
    // the opening chat's history never answers: everything below is before it resolves
    session_history_and_subscribe: (params) => params.session_id === "other" ? new Promise(() => {}) as never : undefined,
  } }, async (app) => {
    await app.findByText("Fixture history title", {}, { timeout: 3000 });
    const header = () => select(app, ".shell-header > .chat-header");
    expect(header().textContent).toContain("Fixture chat");
    await click(await waitFor(() => select(app, 'a[data-chat-id="other"]')));
    expect(header().textContent, "the old title stays in the header").not.toContain("Fixture chat");
    expect(app.queryByText("Fixture history title"), "the old transcript stays on screen").toBeNull();
    expect(app.container.querySelector('[data-part="timeline"]'), "the old timeline stays mounted").toBeNull();
    expect(app.getByText("loading chat…")).toBeTruthy();
    expect(app.container.querySelector(".transcript .module-skeleton"), "transcript skeleton").not.toBeNull();
    expect(app.container.querySelector('.page-chat-surface > [data-part="composer"][aria-hidden="true"]'), "composer frame").not.toBeNull();
    // the header the loaded chat will show, without its actions yet
    expect([...header().querySelectorAll(".chat-heading > *")].map((part) => part.textContent)).toEqual(["Fixture page", "/", "Other fixture chat"]);
    expect(header().querySelector(".chat-actions")).toBeNull();
  });
});

// M9: the page runs without zeta, so a zeta that is down hides only the chat, never the page
test("with zeta down, a page view still shows its page; only the chat panel says zeta is not running", async () => {
  await withApp("controller", { offline: true, page: { code: { version: 1, digest: "fixture" } } }, async (app) => {
    for (let turn = 0; turn < 50 && !app.container.querySelector(".page-view.docked .page-frame"); turn++) await act(async () => {});
    expect(app.container.querySelector(".page-view.docked .page-frame"), "the page frame").not.toBeNull();
    expect(app.container.querySelector(".page-view.docked .page-chat .connection-state")?.textContent).toContain("zeta serve is not running.");
  });
});

// a chat whose stored state already matches is not written again: each write reloads every chat list (an aborted read per load)
test("opening a chat whose stored state is already idle writes no state", async () => {
  await withApp("controller", { attached: true }, async (_app, writes) => {
    expect(writes.filter((write) => write.startsWith('PATCH /api/chats/session {"last_state":'))).toEqual([]);
  });
});

test("a cold open shows the crumb the address already names in the loading header", async () => {
  await withApp("controller", { attached: true, rpc: { resume: () => new Promise(() => {}) } }, async (app) => {
    expect(app.getByText("loading chat…")).toBeTruthy();
    const heading = select(app, ".shell-header > .chat-header .chat-heading");
    expect([...heading.children].map((part) => part.textContent)).toEqual(["home", "/", "Fixture chat"]);
  });
});

// ux U7 m1: a chat held in another tab showed its title as a mouse-only click target
test("a chat held in another tab shows its title as plain text: no click target, no tab stop", async () => {
  const realWait = controlledRetry.wait;
  controlledRetry.wait = async () => {};
  try {
    const refusal = { error: { code: -32014, message: "session is controlled by another client", data: { code: "session_controlled", session_id: "session" } } };
    await withApp("controller", { attached: true, rpc: { resume: () => refusal } }, async (app) => {
      await app.findByText("this chat is open or kept running in another tab. you can read it here.", {}, { timeout: 3000 });
      const title = select(app, ".chat-header .chat-title");
      expect(title.tagName).toBe("STRONG");
      await click(title);
      expect(app.queryByText("rename this chat in the tab that has it open.", { ignore: '[aria-hidden="true"]' }), "a click on plain text answers like a control").toBeNull();
      expect(title.getAttribute("tabindex")).toBeNull();
    });
  } finally { controlledRetry.wait = realWait; }
});

// ux U7 M2: at 390 the rename field was 106 px wide, beside the crumb and the actions
test("at 390 the rename field takes the whole header: the crumb and actions step aside while it is open", async () => {
  const happyDOM = (window as unknown as { happyDOM: { setViewport(size: { width: number; height: number }): void } }).happyDOM;
  const viewport = { width: innerWidth, height: innerHeight };
  // happy-dom matches no comma-separated media list; a browser matches when any part does, here the width
  const styles = await Promise.all(["tokens.css", "shell.css"].map(async (file) => {
    const style = document.createElement("style");
    style.textContent = (await Bun.file(new URL(`./${file}`, import.meta.url)).text()).replaceAll("(max-width: 760px), (max-height: 500px)", "(max-width: 760px)");
    document.head.append(style);
    return style;
  }));
  happyDOM.setViewport({ width: 390, height: 844 });
  // happy-dom keeps an element's computed style across a :has() change in a sibling: read a fresh copy of the header
  const display = (header: Element) => {
    const copy = header.cloneNode(true) as HTMLElement;
    header.after(copy);
    try { return [copy.querySelector(".chat-actions"), ...copy.querySelectorAll(".chat-heading > span")].map((part) => `${part?.textContent}: ${getComputedStyle(part!).display}`); }
    finally { copy.remove(); }
  };
  try {
    await withApp("controller", { attached: true }, async (app) => {
      const header = select(app, ".shell-header > .chat-header");
      expect(display(header), "the crumb and actions show at rest").toEqual(["idleAgentsHealthVersions: flex", "Fixture page: block", "/: block"]);
      await click(app.getByRole("button", { name: "Rename chat: Fixture chat" }));
      expect(getComputedStyle(select(app, ".chat-title-edit")).flexGrow).toBe("1");
      expect(display(header), "the crumb and actions keep their room").toEqual(["idleAgentsHealthVersions: none", "Fixture page: none", "/: none"]);
    });
  } finally {
    styles.forEach((style) => style.remove());
    happyDOM.setViewport(viewport);
  }
});

// ux U7 M1 timing: an in-app switch to a chat another tab holds waited out the reload-race retry (4 resumes, 1.5 s)
describe("an in-app switch and the reload-race retry", () => {
  const realWait = controlledRetry.wait;
  let waits = 0;
  beforeEach(() => { waits = 0; controlledRetry.wait = async () => { waits++; }; });
  afterEach(() => { controlledRetry.wait = realWait; });
  const refusal = (id: string) => ({ error: { code: -32014, message: "session is controlled by another client", data: { code: "session_controlled", session_id: id } } });
  const other = { ...chat, session_id: "other", title: "Other fixture chat", updated_at: "2026-01-02" };
  const resumes = (log: string[], id: string) => log.filter((entry) => entry === id).length;

  test("a chat picked in the sidebar that another tab holds opens read-only on the first refusal, with no wait", async () => {
    const log: string[] = [];
    await withApp("controller", { attached: true, extraChat: other, rpc: {
      resume: (params) => { log.push(String(params.session_id)); return params.session_id === "other" ? refusal("other") : undefined; },
    } }, async (app) => {
      await waitFor(() => select(app, '[data-part="composer"] textarea'));
      await click(await waitFor(() => select(app, 'a[data-chat-id="other"]')));
      await app.findByText("this chat is open or kept running in another tab. you can read it here.", {}, { timeout: 3000 });
      expect(resumes(log, "other"), "resumes of the held chat").toBe(1);
      expect(waits, "retry pauses").toBe(0);
    });
  });

  test("a page load that names a held chat keeps its reload-race retries: 4 resumes, 3 pauses", async () => {
    const log: string[] = [];
    await withApp("controller", { attached: true, rpc: { resume: (params) => { log.push(String(params.session_id)); return refusal("session"); } } }, async (app) => {
      await app.findByText("this chat is open or kept running in another tab. you can read it here.", {}, { timeout: 3000 });
      expect(resumes(log, "session")).toBe(4);
      expect(waits).toBe(3);
    });
  });

  // zeta answers one socket's requests in order, and refuses a resume only for another client's chat: model that, and
  // switch A -> B -> A before B's history answers. this tab must end on A as its controller, never read-only
  test("a quick A -> B -> A switch ends on A, attached and writable", async () => {
    const log: string[] = [];
    let held: string | null = "session";
    let answer: (() => void) | null = null;
    await withApp("controller", { attached: true, extraChat: other, joined: { messages: [userMessage] }, rpc: {
      // this socket holds one chat at a time; its own resume of any chat is never refused
      resume: (params) => { log.push(String(params.session_id)); held = String(params.session_id); return undefined; },
      session_history_and_subscribe: (params) => params.session_id === "other" ? new Promise<object>((resolve) => { answer = () => resolve({ result: { messages: [], next_before: null, status: { session: { session_id: "other" }, state: "idle" } } }); }) as never : undefined,
    } }, async (app) => {
      await app.findByText("Fixture history title", {}, { timeout: 3000 });
      await click(await waitFor(() => select(app, 'a[data-chat-id="other"]')));
      await waitFor(() => expect(log).toContain("other"));
      await click(select(app, 'a[data-chat-id="session"]'));
      await act(async () => answer?.());
      await app.findByText("Fixture history title", {}, { timeout: 3000 });
      expect(held).toBe("session");
      expect(log.at(-1)).toBe("session");
      expect(app.queryByText("this chat is open or kept running in another tab. you can read it here.")).toBeNull();
      expect(select(app, '[data-part="composer"]').getAttribute("data-state")).not.toBe("read-only");
      expect(waits).toBe(0);
    });
  });
});

// ux U7b N1: a chat that failed to open showed only zeta's raw error, with no header and no way on
test("a chat that fails to open keeps the chat frame, says so plainly, hides the raw reason behind a toggle, and offers a way on", async () => {
  const other = { ...chat, session_id: "other", title: "Other fixture chat", updated_at: "2026-01-02" };
  const log: string[] = [];
  await withApp("controller", { attached: true, extraChat: other, rpc: {
    resume: (params) => { log.push(String(params.session_id)); return params.session_id === "other" ? { error: { code: -32603, message: "session not found: other" } } : undefined; },
  } }, async (app) => {
    await waitFor(() => select(app, '[data-part="composer"] textarea'));
    await click(await waitFor(() => select(app, 'a[data-chat-id="other"]')));
    const alert = await app.findByRole("alert", {}, { timeout: 3000 });
    const header = select(app, ".shell-header > .chat-header");
    expect([...header.querySelectorAll(".chat-heading > *")].map((part) => part.textContent), "the header keeps its crumb and title").toEqual(["home", "/", "Other fixture chat"]);
    expect(app.container.querySelector(".page-chat-surface > section.transcript"), "the transcript area stands").not.toBeNull();
    expect(alert.textContent, "the plain sentence").toBe("This chat could not be opened");
    const details = alert.closest(".module-state")?.querySelector("details");
    expect(details?.querySelector("summary")?.textContent, "a toggle names the raw reason").toBe("Details");
    expect(details?.textContent, "the raw reason sits behind the toggle").toContain("session not found: other");
    expect(details?.open, "the raw reason starts closed").toBe(false);
    const retry = app.getByRole("button", { name: "Try again" });
    const fresh = app.getByRole("button", { name: "New chat" });
    for (const control of [details!.querySelector("summary")!, retry, fresh]) {
      expect(disabled(control as HTMLElement), `${control.textContent} is off`).toBe(false);
      (control as HTMLElement).focus();
      expect(document.activeElement === control, `${control.textContent} takes keyboard focus`).toBe(true);
    }
    const before = log.filter((id) => id === "other").length;
    await click(retry);
    await waitFor(() => expect(log.filter((id) => id === "other").length, "Try again opens the chat again").toBe(before + 1));
  });
});

// ux U7b N3: the sidebar kept the old chat as current until the new one's history came back (~70 ms)
test("right after a switch the sidebar marks only the chat being opened as current, before its history answers", async () => {
  const other = { ...chat, session_id: "other", title: "Other fixture chat", updated_at: "2026-01-02" };
  await withApp("controller", { attached: true, extraChat: other, joined: { messages: [userMessage] }, rpc: {
    session_history_and_subscribe: (params) => params.session_id === "other" ? new Promise(() => {}) as never : undefined,
  } }, async (app) => {
    await app.findByText("Fixture history title", {}, { timeout: 3000 });
    const current = () => [...app.container.querySelectorAll(".chat-row.current")].map((row) => row.getAttribute("data-chat-id"));
    expect(current()).toEqual(["session"]);
    await click(await waitFor(() => select(app, 'a[data-chat-id="other"]')));
    expect(app.getByText("loading chat…"), "still before the history answers").toBeTruthy();
    expect(current(), "the rows marked current").toEqual(["other"]);
    expect(select(app, 'a[data-chat-id="other"]').getAttribute("aria-current")).toBe("page");
    expect(select(app, 'a[data-chat-id="session"]').getAttribute("aria-current")).toBeNull();
  });
});

// review U7b m3: the slow-attach Retry in the switch frame dropped the switch, so the old chat showed again
test("the slow-attach Retry in the switch frame keeps the frame until the selected chat is ready", async () => {
  const other = { ...chat, session_id: "other", title: "Other fixture chat", updated_at: "2026-01-02" };
  const realTimeout = globalThis.setTimeout;
  // the slow-attach mark (15 s) comes at once; every other timer is real
  globalThis.setTimeout = ((handler: () => void, delay?: number, ...rest: unknown[]) => realTimeout(handler, delay === 15_000 ? 0 : delay, ...rest)) as typeof setTimeout;
  const answers: Array<() => void> = [];
  try {
    await withApp("controller", { attached: true, extraChat: other, joined: { messages: [userMessage] }, rpc: {
      resume: (params) => params.session_id === "other" ? new Promise<object>((resolve) => { answers.push(() => resolve({ result: { session: { session_id: "other" } } })); }) as never : undefined,
      session_history_and_subscribe: (params) => params.session_id === "other" ? { result: { messages: [], next_before: null, status: { session: { session_id: "other" }, state: "idle" } } } : undefined,
    } }, async (app) => {
      await app.findByText("Fixture history title", {}, { timeout: 3000 });
      const header = () => select(app, ".shell-header > .chat-header");
      await click(await waitFor(() => select(app, 'a[data-chat-id="other"]')));
      await click(await app.findByRole("button", { name: "Try again" }, { timeout: 3000 }));
      await waitFor(() => expect(answers.length).toBe(2));
      expect(app.queryByText("Fixture history title") === null, "the old transcript came back after Retry").toBe(true);
      expect(header().textContent, "the old title came back after Retry").not.toContain("Fixture chat");
      expect(app.container.querySelector(".transcript .module-skeleton"), "the switch frame stays").not.toBeNull();
      await act(async () => answers.at(-1)!());
      await waitFor(() => expect(header().textContent).toContain("Other fixture chat"));
      expect(new URLSearchParams(location.search).get("chat")).toBe("other");
    });
  } finally { globalThis.setTimeout = realTimeout; }
});

// review U7b m4: Back/Forward to a chat another tab holds waited out the reload-race retries (4 resumes, ~1.5 s)
describe("Back and Forward stay in-app: no reload-race retries", () => {
  const realWait = controlledRetry.wait;
  let waits = 0;
  beforeEach(() => { waits = 0; controlledRetry.wait = async () => { waits++; }; });
  afterEach(() => { controlledRetry.wait = realWait; });
  const other = { ...chat, session_id: "other", title: "Other fixture chat", updated_at: "2026-01-02" };
  const refusal = { error: { code: -32014, message: "session is controlled by another client", data: { code: "session_controlled", session_id: "other" } } };
  const heldText = "this chat is open or kept running in another tab. you can read it here.";
  // what the browser does on Back or Forward: the address changes, then popstate
  const pop = (url: string) => act(async () => { history.replaceState({}, "", url); dispatchEvent(new PopStateEvent("popstate")); });

  // Back: A -> held -> A, then Back to held. Forward: the same, Back to held, Back to A, then Forward to held
  test.each([["Back", ["/?chat=other"]], ["Forward", ["/?chat=other", "/?chat=session", "/?chat=other"]]] as const)("%s to a held chat asks zeta once, with no pause", async (_way, steps) => {
    const log: string[] = [];
    await withApp("controller", { attached: true, extraChat: other, rpc: {
      resume: (params) => { log.push(String(params.session_id)); return params.session_id === "other" ? refusal : undefined; },
    } }, async (app) => {
      await waitFor(() => select(app, '[data-part="composer"] textarea'));
      await click(await waitFor(() => select(app, 'a[data-chat-id="other"]')));
      await app.findByText(heldText, {}, { timeout: 3000 });
      await click(select(app, 'a[data-chat-id="session"]'));
      await waitFor(() => expect(app.queryByText(heldText)).toBeNull());
      for (const url of steps.slice(0, -1)) {
        await pop(url);
        await waitFor(() => expect(log.at(-1)).toBe(new URLSearchParams(url.slice(1)).get("chat")!));
        await waitFor(() => expect(Boolean(app.queryByText(heldText))).toBe(url.endsWith("other")), { timeout: 3000 });
      }
      waits = 0;
      const before = log.filter((id) => id === "other").length;
      await pop(steps.at(-1)!);
      await app.findByText(heldText, {}, { timeout: 3000 });
      expect(log.filter((id) => id === "other").length - before, "resumes of the held chat").toBe(1);
      expect(waits, "retry pauses").toBe(0);
    });
  });
});

// review U7b m2: a refused switch brought the kept chat back by remount: its reading position went to the bottom and the
// composer lost focus
test("a refused switch gives the kept chat back where the reader was: scroll position and composer focus", async () => {
  const other = { ...chat, session_id: "other", title: "Other fixture chat", updated_at: "2026-01-02" };
  const messages = Array.from({ length: 80 }, (_, index) => ({ id: `message-${index}`, role: "user", content: [{ type: "text", text: `Fixture row ${index}` }] }));
  const parkedLimit = { error: { code: -32004, message: "parked limit", data: { reason: "parked_limit", parked: ["parked"] } } };
  await withApp("controller", { attached: true, extraChat: other, joined: { messages }, rpc: {
    resume: (params) => params.session_id === "other" ? parkedLimit : undefined,
  } }, async (app) => {
    await app.findByText("Fixture row 79", {}, { timeout: 3000 });
    const scroll = () => select(app, '[data-part="timeline-scroll"]');
    const bottom = scroll().scrollTop;
    expect(bottom, "the chat opens at its bottom").toBeGreaterThan(400);
    // the reader scrolls up, then focuses the composer
    await act(async () => { fireEvent.wheel(scroll(), { deltaY: -400 }); scroll().scrollTop = 200; fireEvent.scroll(scroll()); });
    await act(async () => { await new Promise((resolve) => requestAnimationFrame(resolve)); });
    const read = scroll().scrollTop;
    expect(read, "the reader's scroll stands").toBe(200);
    const field = select(app, '[data-part="composer"] textarea');
    await act(async () => field.focus());
    await click(select(app, 'a[data-chat-id="other"]'));
    await waitFor(() => select(app, ".limit-notice"), { timeout: 4000 });
    expect(scroll().scrollTop, "the kept chat came back at its bottom, not where the reader was").toBe(read);
    const back = select(app, '[data-part="composer"] textarea');
    expect(document.activeElement === back, `focus is on ${document.activeElement?.tagName}, not the kept chat's composer`).toBe(true);
  });
});

// ux U7b N2: at 390 the chat title showed 11-14 characters; the gaps and action padding took room the title can use
test("at 390 the header gives the title more room: tighter gaps and action padding, touch targets kept, title still ellipsized", async () => {
  const happyDOM = (window as unknown as { happyDOM: { setViewport(size: { width: number; height: number }): void } }).happyDOM;
  const viewport = { width: innerWidth, height: innerHeight };
  const styles = await Promise.all(["tokens.css", "shell.css"].map(async (file) => {
    const style = document.createElement("style");
    style.textContent = (await Bun.file(new URL(`./${file}`, import.meta.url)).text()).replaceAll("(max-width: 760px), (max-height: 500px)", "(max-width: 760px)");
    document.head.append(style);
    return style;
  }));
  happyDOM.setViewport({ width: 390, height: 844 });
  try {
    await withApp("controller", { attached: true }, async (app) => {
      const header = getComputedStyle(select(app, ".shell-header > .chat-header"));
      const actions = getComputedStyle(select(app, ".chat-header .chat-actions"));
      const agents = getComputedStyle(app.getByRole("button", { name: "Agents" }));
      const title = getComputedStyle(app.getByRole("button", { name: "Rename chat: Fixture chat" }));
      expect([header.columnGap || header.gap, actions.columnGap || actions.gap], "header and action gaps").toEqual(["8px", "4px"]);
      expect([agents.getPropertyValue("padding-inline") || `${agents.paddingLeft} ${agents.paddingRight}`, agents.minWidth, agents.minHeight], "action padding and touch target").toEqual(["4px", "44px", "44px"]);
      expect([title.overflow, title.textOverflow, title.whiteSpace], "the title still ellipsizes").toEqual(["hidden", "ellipsis", "nowrap"]);
    });
  } finally {
    styles.forEach((style) => style.remove());
    happyDOM.setViewport(viewport);
  }
});

// the gate's mcp setup check: achilles's own instruction for a failed open is read at once, not behind the toggle
test("a chat that fails to open because zeta does not trust achilles shows the setup instruction in the alert, with no toggle", async () => {
  const other = { ...chat, session_id: "other", title: "Other fixture chat", updated_at: "2026-01-02" };
  await withApp("controller", { attached: true, extraChat: other, rpc: {
    resume: (params) => params.session_id === "other" ? { error: { code: -32602, message: "MCP server is not a trusted global server: achilles" } } : undefined,
  } }, async (app) => {
    await waitFor(() => select(app, '[data-part="composer"] textarea'));
    await click(await waitFor(() => select(app, 'a[data-chat-id="other"]')));
    const alert = await app.findByRole("alert", {}, { timeout: 3000 });
    expect(alert.textContent, "the instruction is read with the alert").toContain("add it to $ZETA_HOME/mcp.json, then restart zeta serve.");
    expect(alert.closest(".module-state")?.querySelector("details") ?? null, "no toggle hides it").toBeNull();
  });
});

// ux U7c N1, N3, N4: every chat that cannot open goes through one frame (ChatOpenFailure), whatever the reason; the
// missing-session route used to show a bare "this chat no longer exists" screen with an empty header and no current row
describe("one failure frame for every chat that cannot open", () => {
  const other = { ...chat, session_id: "other", title: "Other fixture chat", updated_at: "2026-01-02" };
  const parkedChat = { ...chat, session_id: "parked", title: "Parked chat", updated_at: "2026-01-03" };
  const notFound = { error: { code: -32003, message: "session not found", data: { code: "session_not_found" } } };
  const broken = { error: { code: -32603, message: "fixture internal failure 4242" } };
  const full = { error: { code: -32004, message: "resident limit", data: { reason: "resident_limit" } } };
  const turnRuns = { error: { code: -32004, message: "busy" } };
  const parkedFull = { error: { code: -32004, message: "parked limit", data: { reason: "parked_limit", parked: ["parked"] } } };
  const listed = (...rows: object[]) => (path: string) => path.startsWith("/api/chats?") ? Response.json({ chats: rows, next: null, approval_count: 0 }) : undefined;
  type Row = {
    name: string; options: Options; switchTo?: string; start?: (app: RenderResult) => Promise<void>;
    header: string[]; line: string; details: "none" | "closed"; actions: string[]; focus: "heading" | "notice" | "Try again"; current: string[]; kept?: string[];
  };
  // every phase of the active chat that is not a working chat (openFailure's exhaustive switch) has a row here
  const rows: Row[] = [
    { name: "missing: a listed chat whose session was deleted, opened from the sidebar", options: { attached: true, extraChat: other, rpc: { resume: (params) => params.session_id === "other" ? notFound : undefined } }, switchTo: "other",
      header: ["home", "/", "Other fixture chat"], line: "This chat no longer exists.", details: "none", actions: ["New chat", "Back to home"], focus: "heading", current: ["other"] },
    { name: "missing: a random chat id in the address", options: { path: "/?chat=deadbeef", extraChat: chat, rpc: { resume: (params) => params.session_id === "deadbeef" ? notFound : undefined } },
      header: ["home", "/", "Chat not found"], line: "This chat no longer exists.", details: "none", actions: ["New chat", "Back to home"], focus: "heading", current: [] },
    { name: "page-missing: the address names a page that is gone", options: { path: "/gone-page", http: (path) => path.startsWith("/api/pages/") && path.includes("gone-page") ? new Response("page not found", { status: 404 }) : undefined },
      header: ["Page not found"], line: "This page no longer exists.", details: "none", actions: ["Go home", "New chat"], focus: "heading", current: [] },
    { name: "error: a generic failure, opened from the sidebar", options: { attached: true, extraChat: other, rpc: { resume: (params) => params.session_id === "other" ? broken : undefined } }, switchTo: "other",
      header: ["home", "/", "Other fixture chat"], line: "This chat could not be opened", details: "closed", actions: ["Try again", "New chat"], focus: "heading", current: ["other"] },
    { name: "error: home's default chat (no chat in the address) names the chat it tried", options: { extraChat: chat, rpc: { resume: () => broken } },
      header: ["home", "/", "Fixture chat"], line: "This chat could not be opened", details: "closed", actions: ["Try again", "New chat"], focus: "heading", current: ["session"] },
    { name: "refused: zeta has no room for another open chat", options: { path: "/?chat=other", extraChat: other, rpc: { resume: () => full } },
      header: ["home", "/", "Other fixture chat"], line: "Too many chats are open: try again in a minute, or stay.", details: "closed", actions: ["Try again", "Stay"], focus: "notice", current: ["other"] },
    { name: "refused: this tab keeps too many chats running, with no chat on screen", options: { path: "/?chat=other", http: listed(other, parkedChat), rpc: {
      resume: (params) => params.session_id === "other" ? parkedFull : undefined,
      status: () => ({ result: { session: null, state: "idle", parked_sessions: [{ session_id: "parked", state: "running", pending_approvals: 0 }] } }),
    } },
      header: ["home", "/", "Other fixture chat"], line: 'Too many chats are running in this tab: stop one to open "Other fixture chat", or stay.', details: "closed", actions: ['Stop "Parked chat" and switch', "Stay"], focus: "notice", current: ["other"] },
    { name: "busy: another chat's turn runs, with no chat on screen", options: { path: "/?chat=other", http: listed(chat, other), rpc: {
      resume: (params) => params.session_id === "other" ? turnRuns : undefined,
      status: () => ({ result: { session: { session_id: "session" }, state: "running" } }),
    } },
      header: ["home", "/", "Other fixture chat"], line: '"Fixture chat" is still running. Open it to approve or stop it, then try again.', details: "none", actions: ["Open it", "Try again"], focus: "notice", current: ["other"] },
    { name: "busy: a chat this list does not show runs, with no chat on screen", options: { path: "/?chat=other", http: listed(other), rpc: {
      resume: (params) => params.session_id === "other" ? turnRuns : undefined,
      status: () => ({ result: { session: { session_id: "unlisted" }, state: "running" } }),
    } },
      header: ["home", "/", "Other fixture chat"], line: "Another chat is still running. Approve or stop it, then try again.", details: "none", actions: ["Try again"], focus: "notice", current: ["other"] },
    { name: "create: a new chat that could not be made keeps the message typed for it", options: { pending: true, unsentNew: true, http: blockedCreation },
      header: ["home", "/", "New chat"], line: "This chat could not be created", details: "closed", actions: ["Try again", "Start over"], focus: "Try again", current: [], kept: ["fixture kept message"] },
    { name: "create: a new chat started from an open chat could not be made", options: { attached: true, http: blockedCreation },
      start: async (app) => { await click(await waitFor(() => select(app, tag("shell.new-chat")))); },
      header: ["home", "/", "New chat"], line: "This chat could not be created", details: "closed", actions: ["Try again", "Start over"], focus: "Try again", current: ["session"] },
    // a reload resumes the pending create while the address still names the chat shown before it: the header names the new chat
    { name: "create: the pending create resumed by a reload, with another chat in the address", options: { attached: true, pending: true, http: blockedCreation },
      header: ["home", "/", "New chat"], line: "This chat could not be created", details: "closed", actions: ["Try again", "Start over"], focus: "Try again", current: ["session"] },
  ];
  test.each(rows)("$name", async (row) => {
    await withApp("controller", row.options, async (app) => {
      if (row.switchTo) {
        await waitFor(() => select(app, '[data-part="composer"] textarea'));
        await click(await waitFor(() => select(app, `a[data-chat-id="${row.switchTo}"]`)));
      }
      await row.start?.(app);
      const frame = await waitFor(() => select(app, ".page-chat-surface > section.transcript.chat-open-failed"), { timeout: 4000 });
      // the notice's text comes in once its chats are looked up
      const lineOf = () => { const alert = frame.querySelector('[role="alert"]'); return (alert?.querySelector("h2") ?? alert?.querySelector(".limit-text > p"))?.textContent; };
      await waitFor(() => expect(lineOf(), "the plain line").toBe(row.line));
      const header = select(app, ".shell-header > .chat-header");
      expect([...header.querySelectorAll(".chat-heading > *")].map((part) => part.textContent), "header crumb and title").toEqual(row.header);
      const alerts = [...frame.querySelectorAll('[role="alert"]')];
      expect(alerts.length, "one alert in the frame").toBe(1);
      expect(app.container.querySelectorAll('[role="alert"]').length, "no second notice outside the frame").toBe(1);
      const details = frame.querySelector("details");
      expect(details ? details.open ? "open" : "closed" : "none", "Details").toBe(row.details);
      const actions = [...frame.querySelectorAll<HTMLElement>("button, a.ui-button")].filter((control) => !control.closest("details"));
      expect(actions.map((control) => control.textContent), "the ways on").toEqual(row.actions);
      expect(actions.every((control) => control.classList.contains("ui-button")), "every way on is a ui-button").toBe(true);
      const focused = row.focus === "heading" ? frame.querySelector(".module-state h2") : row.focus === "notice" ? frame.querySelector(".limit-state") : actions.find((control) => control.textContent === row.focus);
      expect(document.activeElement === focused, `focus is on ${document.activeElement?.tagName}.${document.activeElement?.className}, not the ${row.focus}`).toBe(true);
      expect([...app.container.querySelectorAll('a[data-chat-id][aria-current="page"]')].map((link) => link.getAttribute("data-chat-id")), "the current sidebar row").toEqual(row.current);
      expect([...frame.querySelectorAll(".kept-message blockquote")].map((quote) => quote.textContent), "the kept messages").toEqual(row.kept ?? []);
      expect(app.container.querySelector(".full-state"), "the old bare screen").toBeNull();
    });
  });

  // ux U7c N2: Try again dropped keyboard focus to the page body while it ran, and after it failed again
  test("Try again keeps keyboard focus on the pressed button while it runs and after it fails again", async () => {
    const answers: Array<() => void> = [];
    let resumes = 0;
    await withApp("controller", { attached: true, extraChat: other, rpc: {
      resume: (params) => params.session_id !== "other" ? undefined : ++resumes === 1 ? broken : new Promise<object>((resolve) => { answers.push(() => resolve(broken)); }) as never,
    } }, async (app) => {
      await waitFor(() => select(app, '[data-part="composer"] textarea'));
      await click(await waitFor(() => select(app, 'a[data-chat-id="other"]')));
      const retry = await app.findByRole("button", { name: "Try again" }, { timeout: 4000 });
      await act(async () => retry.focus());
      await click(retry);
      await waitFor(() => expect(answers.length).toBe(1));
      expect(document.activeElement === retry, `while trying, focus is on ${document.activeElement?.tagName}`).toBe(true);
      expect([retry.textContent, retry.getAttribute("aria-disabled")], "the pressed button says it is trying").toEqual(["Trying…", "true"]);
      await act(async () => answers[0]!());
      await waitFor(() => expect(retry.textContent).toBe("Try again"));
      expect(document.activeElement === retry, `after the second failure, focus is on ${document.activeElement?.tagName}`).toBe(true);
    });
  });

  test("the slow-attach Try again keeps keyboard focus on the pressed button while the chat attaches", async () => {
    const realTimeout = globalThis.setTimeout;
    // only the switch's slow-attach mark (15 s) comes at once: the retry's own mark stays at 15 s, so "Trying…" holds
    let armed = false;
    globalThis.setTimeout = ((handler: () => void, delay?: number, ...rest: unknown[]) => {
      const now = armed && delay === 15_000;
      if (now) armed = false;
      return realTimeout(handler, now ? 0 : delay, ...rest);
    }) as typeof setTimeout;
    try {
      await withApp("controller", { attached: true, extraChat: other, rpc: { resume: (params) => params.session_id === "other" ? new Promise(() => {}) as never : undefined } }, async (app) => {
        await waitFor(() => select(app, '[data-part="composer"] textarea'));
        armed = true;
        await click(await waitFor(() => select(app, 'a[data-chat-id="other"]')));
        const retry = await app.findByRole("button", { name: "Try again" }, { timeout: 3000 });
        await act(async () => retry.focus());
        await click(retry);
        expect(document.activeElement === retry, `focus is on ${document.activeElement?.tagName}`).toBe(true);
        expect(retry.textContent).toBe("Trying…");
      });
    } finally {
      globalThis.setTimeout = realTimeout;
    }
  });

  // review U7e m2: home's default attach tries its newest listed chat, then the page's own one; the header named the
  // newest even when that one was gone and the page's own chat is the one that failed
  test("home's default attach names the chat that failed, not the newest listed one, and marks its row", async () => {
    const newer = { ...chat, session_id: "newer", title: "Newer fixture chat", updated_at: "2026-01-05" };
    await withApp("controller", { page: { zeta_session_id: "session" }, http: listed(newer, chat), rpc: { resume: (params) => params.session_id === "newer" ? notFound : broken } }, async (app) => {
      await waitFor(() => select(app, ".page-chat-surface > section.chat-open-failed"), { timeout: 4000 });
      const header = select(app, ".shell-header > .chat-header");
      expect([...header.querySelectorAll(".chat-heading > *")].map((part) => part.textContent), "header crumb and title").toEqual(["home", "/", "Fixture chat"]);
      expect([...app.container.querySelectorAll('a[data-chat-id][aria-current="page"]')].map((link) => link.getAttribute("data-chat-id")), "the current sidebar row").toEqual(["session"]);
    });
  });

  // review U7e m3: the too-many-chats notice's Try again swapped the frame for the loading screen; focus fell to the body
  test("the too-many-chats Try again keeps keyboard focus on the pressed button while it runs and after it is refused again", async () => {
    const answers: Array<() => void> = [];
    let hold = false;
    await withApp("controller", { path: "/?chat=other", extraChat: other, rpc: {
      resume: () => hold ? new Promise<object>((resolve) => { answers.push(() => resolve(full)); }) as never : full,
    } }, async (app) => {
      const retry = await waitFor(() => select(app, ".chat-open-failed .limit-state .chat-held-actions button"), { timeout: 4000 });
      expect(retry.textContent).toBe("Try again");
      await act(async () => retry.focus());
      hold = true;
      await click(retry);
      await waitFor(() => expect(answers.length).toBe(1));
      expect(document.activeElement === retry, `while trying, focus is on ${document.activeElement?.tagName}`).toBe(true);
      expect([retry.textContent, retry.getAttribute("aria-disabled")], "the pressed button says it is trying").toEqual(["Trying…", "true"]);
      hold = false;
      await act(async () => answers[0]!());
      await waitFor(() => expect(retry.textContent).toBe("Try again"), { timeout: 4000 });
      expect(document.activeElement === retry, `after the second refusal, focus is on ${document.activeElement?.tagName}`).toBe(true);
    });
  });

  // review U7e M1: after a failed create's Try again, Start over showed the old frame, "Trying…", for its whole attach
  test("Start over after a failed create's Try again shows the loading chat, not the old frame", async () => {
    let hang = false;
    await withApp("controller", { pending: true, http: (path, method) => blockedCreation(path, method) ?? (hang && path === "/api/pages/home" ? new Promise<Response>(() => {}) as never : undefined) }, async (app, writes) => {
      const posts = () => writes.filter((write) => write.startsWith("POST /api/pages/page/chats")).length;
      await click(await app.findByRole("button", { name: "Try again" }, { timeout: 4000 }));
      await waitFor(() => expect(posts()).toBe(2));
      await waitFor(() => select(app, ".chat-open-failed"));
      hang = true;
      await click(app.getByRole("button", { name: "Start over" }));
      await waitFor(() => select(app, ".transcript.chat-loading"));
      expect(app.container.querySelector(".chat-open-failed")?.textContent ?? null, "the old frame").toBeNull();
    });
  });

  // review U7e m4: New chat pressed while an error frame's Try again ran left that frame, "Trying…", until the chat was made
  test("New chat during an error frame's Try again takes the old frame away", async () => {
    let resumes = 0;
    await withApp("controller", { attached: true, extraChat: other, rpc: {
      resume: (params) => params.session_id !== "other" ? undefined : ++resumes === 1 ? broken : new Promise<object>(() => {}) as never,
      new_session: () => new Promise<object>(() => {}) as never,
    } }, async (app) => {
      await waitFor(() => select(app, '[data-part="composer"] textarea'));
      await click(await waitFor(() => select(app, 'a[data-chat-id="other"]')));
      await click(await app.findByRole("button", { name: "Try again" }, { timeout: 4000 }));
      await waitFor(() => expect(resumes).toBe(2));
      expect(app.getByRole("button", { name: "Trying…" })).toBeTruthy();
      await click(app.getByRole("button", { name: "New chat" }));
      await waitFor(() => expect(app.container.querySelector(".chat-open-failed")?.textContent ?? null, "the old frame").toBeNull());
    });
  });

  // review U7e m5: a page with no chat yet titles its header in sentence case
  test("a page's new-chat box has the header title New chat", async () => {
    await withApp("controller", {}, async (app) => {
      await waitFor(() => select(app, '[data-part="composer"] textarea'));
      expect(select(app, ".shell-header > .chat-header .chat-title").textContent).toBe("New chat");
    });
  });

  // ux U7c N5: the refused-switch notice was a long line of zeta terms; now one sentence, the rest behind Details
  test("a refused switch says so in one plain sentence, with the chats that hold the slots behind Details", async () => {
    const parked = { ...chat, session_id: "parked", title: "Parked chat", updated_at: "2026-01-03" };
    await withApp("controller", { attached: true, extraChat: other, rpc: {
      resume: (params) => params.session_id === "other" ? { error: { code: -32004, message: "parked limit", data: { reason: "parked_limit", parked: ["parked"] } } } : undefined,
      status: () => ({ result: { session: { session_id: "session" }, state: "idle", parked_sessions: [{ session_id: "parked", state: "running", pending_approvals: 0 }] } }),
    }, http: (path) => path.startsWith("/api/chats?") ? Response.json({ chats: [chat, other, parked], next: null, approval_count: 0 }) : undefined }, async (app) => {
      await waitFor(() => select(app, '[data-part="composer"] textarea'));
      await click(await waitFor(() => select(app, 'a[data-chat-id="other"]')));
      const notice = await waitFor(() => select(app, ".limit-notice"), { timeout: 4000 });
      expect(notice.querySelector(".limit-text > p")?.textContent, "one plain sentence").toBe('Too many chats are running in this tab: stop one to open "Other fixture chat", or stay.');
      const details = notice.querySelector("details");
      expect([details?.querySelector("summary")?.textContent, details?.open], "Details, closed").toEqual(["Details", false]);
      expect(details?.textContent, "the slots and zeta's rule").toBe('DetailsRunning here: "Parked chat". Zeta keeps up to 3 chats running in each tab.');
      expect([...notice.querySelectorAll(".chat-held-actions button")].map((button) => button.textContent)).toEqual(['Stop "Parked chat" and switch', "Stay"]);
    });
  });
});

// U4a: Settings is one place. Accounts, Connections and Telemetry are its pages, never sidebar places of their own
const settingsNav = (app: RenderResult) => within(app.getByRole("navigation", { name: "Settings" }));
const currentPage = (app: RenderResult) => settingsNav(app).getAllByRole("link").filter((link) => link.getAttribute("aria-current") === "page").map((link) => link.textContent);

test.each([
  ["/accounts", "/settings/accounts", "Accounts"],
  ["/connections/user/user", "/settings/connections/user/user", "Connections"],
  ["/telemetry/sessions", "/settings/telemetry/sessions", "Telemetry"],
  ["/settings#telemetry", "/settings/telemetry", "Telemetry"],
] as const)("the old address %s opens %s in place of it, so Back skips it", async (old, next, page) => {
  const pushes = spyOn(history, "pushState");
  try {
    await withApp("controller", { path: old, rpc: { telemetry_overview: () => ({ error: { code: -32000, message: "fixture: no telemetry" } }) } }, async (app) => {
      expect(location.pathname + location.hash).toBe(next);
      expect(currentPage(app)).toEqual([page]);
      expect(pushes).not.toHaveBeenCalled();
    });
  } finally { pushes.mockRestore(); }
});

// Back or Forward to an old address takes its Settings page in place too, on the same connection
test.each([
  ["/accounts", "/settings/accounts", "Accounts"],
  ["/connections/user/fixture", "/settings/connections/user/fixture", "Connections"],
  ["/telemetry/sessions/s_fixture", "/settings/telemetry/sessions/s_fixture", "Telemetry"],
  ["/settings#telemetry", "/settings/telemetry", "Telemetry"],
] as const)("Back or Forward to the old address %s lands on %s", async (old, next, page) => {
  await withApp("controller", { path: "/settings", rpc: { telemetry_overview: () => ({ error: { code: -32000, message: "fixture: no telemetry" } }) } }, async (app, _writes, requests) => {
    await waitFor(() => expect(currentPage(app)).toEqual(["General"]));
    const start = requests.length;
    await act(async () => { history.replaceState({}, "", old); dispatchEvent(new PopStateEvent("popstate")); });
    await waitFor(() => expect(currentPage(app)).toEqual([page]));
    expect(location.pathname + location.hash).toBe(next);
    expect(requests.slice(start).filter((method) => method === "hello")).toEqual([]);
  });
});

test("on a Settings page the sidebar lists Settings once, current, and never Accounts, Connections or Telemetry", async () => {
  await withApp("controller", { path: "/settings/connections/user" }, async (app) => {
    const sidebar = within(select(app, "#surface-sidebar"));
    const manage = within(sidebar.getByRole("navigation", { name: "places" })).getByRole("region", { name: "manage" });
    expect(within(manage).getAllByRole("link").map((link) => [link.textContent, link.getAttribute("aria-current")])).toEqual([["settings", "page"]]);
    expect(sidebar.queryAllByRole("link").map((link) => link.textContent?.trim()).filter((text) => /accounts|connections|telemetry/i.test(text ?? ""))).toEqual([]);
    expect(settingsNav(app).getAllByRole("link").map((link) => [link.textContent, link.getAttribute("href")])).toEqual([
      ["General", "/settings"], ["Accounts", "/settings/accounts"], ["Connections", "/settings/connections"], ["Telemetry", "/settings/telemetry"]]);
    expect(currentPage(app)).toEqual(["Connections"]);
  });
});

test("General shows the display settings on the page, with no dialog and no Display settings button", async () => {
  await withApp("controller", { path: "/settings" }, async (app) => {
    for (const name of ["Theme", "Text font", "Code font", "Text size", "Spacing"]) expect(app.getByRole("radiogroup", { name, hidden: true }).closest("dialog"), name).toBeNull();
    for (const name of ["Vim keys in the message box", "Notifications", "Ask before running tools"]) expect(app.getByRole("switch", { name, hidden: true }).closest("dialog"), name).toBeNull();
    expect(app.queryByRole("button", { name: "Display settings" })).toBeNull();
    expect(document.querySelector("dialog")).toBeNull();
    expect(app.getByRole("heading", { level: 1 }).textContent).toBe("General");
  });
});

// the text a person sees on the page: everything outside a closed Details toggle
const visibleText = (root: Element) => {
  const copy = root.cloneNode(true) as Element;
  copy.querySelectorAll("details").forEach((details) => details.remove());
  return copy.textContent ?? "";
};
const stateSettings = (summary: Record<string, unknown>): Options => ({ path: "/settings", rpc: {
  state_settings: () => ({ result: { model: null, provider: null, approval_mode: null, max_depth: 3, ...summary } }),
} });

test.each([
  ["zeta reports the default it uses", { effective: { model: "fixture-model" } }, "Default (fixture-model)"],
  ["zeta reports no default", {}, "Zeta's default"],
  ["settings.toml names a model", { model: "named-model", effective: { model: "fixture-model" } }, "named-model"],
] as const)("General in plain words when %s: no file names or keys outside Details", async (_name, summary, model) => {
  await withApp("controller", stateSettings(summary), async (app) => {
    await waitFor(() => expect(visibleText(document.querySelector(".sp")!)).toContain(model));
    const general = document.querySelector(".sp")!;
    expect(visibleText(general).match(/settings\.toml|yolo|max_depth|Not set|telemetry|nesting depth/gi)).toBeNull();
    const row = app.getByRole("heading", { name: "Default model" }).closest("section")!;
    expect(row.querySelector(".sp-value")?.textContent).toBe(model);
    // the nesting depth is not something a person sets here: only in Details, in words (U4a strict pass M6)
    expect(app.queryByRole("heading", { name: /nest/i })).toBeNull();
    expect(general.querySelector("details")?.textContent).toContain("Agents can start helpers up to 3 levels down.");
    expect(general.querySelector("details")?.textContent).toContain("agents.max_depth = 3");
    expect(app.getAllByRole("heading", { level: 2 }).map((heading) => heading.textContent)).toEqual(["Look", "New chats", "While you work"]);
  });
});

test("General says a server that always asks, and locks the switch on", async () => {
  await withApp("controller", { path: "/settings", http: (path) => path === "/api/pages/home" ? Response.json({ ...page, approval_mode: "ask" }) : undefined }, async (app) => {
    const ask = await app.findByRole("switch", { name: "Ask before running tools" });
    await app.findByText("This server always asks before tools run.");
    expect([ask.getAttribute("aria-checked"), (ask as HTMLButtonElement).disabled]).toEqual(["true", true]);
  });
});

test("the Telemetry page has one on/off: after this tab turns it on and zeta records nothing yet, it says saved, never off", async () => {
  await withApp("controller", homeSettings, async (app) => {
    await waitFor(() => expect(app.queryAllByText(/Telemetry is off|Nothing is recorded/).length).toBeGreaterThan(0));
    // the old page decided "off" from the receiver, not from the saved choice
    expect(app.queryByText(/Telemetry is off/)).toBeNull();
    const toggle = await app.findByRole("switch", { name: "Record telemetry" });
    await app.findByText("Off. Nothing is recorded.");
    await click(toggle);
    const dialog = await app.findByRole("dialog", { name: "Turn on telemetry?" });
    await click(app.getByRole("checkbox", { name: "I understand this applies to every zeta on this computer." }));
    await click(within(dialog).getByRole("button", { name: "Turn on telemetry" }));
    await app.findByText("Saved. Restart zeta to start recording.");
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(app.queryByText(/Telemetry is off|Nothing is recorded\./)).toBeNull();
  });
});

test("the turn-on review says what it records in one plain sentence; file, address and package names only in Details", async () => {
  await withApp("controller", homeSettings, async (app) => {
    await click(await waitFor(() => select(app, tag("settings.telemetry"))));
    const dialog = await app.findByRole("dialog");
    const what = dialog.querySelector("dd")!.textContent!;
    expect(what.split(/(?<=\.)\s+/).length).toBe(1);
    expect(visibleText(dialog).match(/settings\.toml|127\.0\.0\.1|zeta\[otel\]/g)).toBeNull();
    expect(dialog.querySelector("details")?.textContent).toContain("127.0.0.1:4323");
  });
});

// the raw names a person should not have to read; each may appear only inside a Details toggle (U4a strict pass M1)
const RAW_TOKENS = /settings\.toml|\byolo\b|max_depth|Not set|Agent nesting depth|anthropic:|codex:|\d+[dhm] window|zeta\[otel\]|127\.0\.0\.1|4323|Could not connect to zeta|receiver|spans?\b/gi;
const zeroPoint = { start_ns: 0, end_ns: 1, sessions: 1, traces: 1, spans: 4, errors: 1, model_calls: 1, tool_calls: 1, input_tokens: 20, output_tokens: 2, total_tokens: 22, duration_ns: 1 };
const everySettingsPage: Options = { ...homeSettings, rpc: { ...homeSettings.rpc,
  hello: (params) => ({ result: { protocol_version: "1.2", capabilities: { features: params.features, requests: ["home_settings_get", "home_settings_update", "account_list", "login_start", "login_status"] } } }),
  state_settings: () => ({ result: { model: null, provider: null, approval_mode: null, max_depth: 3 } }),
  account_list: () => ({ result: { revision: "a".repeat(64), data: { accounts: [{ account: "anthropic:default", label: "default", current: true, available: true, default: true, detail: null,
    usage: { freshness: "now", error: null, snapshot: { version: 1, captured_at: new Date().toISOString(), source: "usage_endpoint", windows: [{ kind: "seven_day", used_percent: 5, window_minutes: 10080, resets_at: new Date(Date.now() + 86_400_000).toISOString() }] } } }] } } }),
  telemetry_overview: () => ({ result: { status: { enabled: true, receiver: "ready", endpoint: "builtin", last_export: "ok", last_export_ns: null, raw_days: 14, rollup_days: 90, max_bytes: 1e6, used_bytes: 1e3, oldest_raw_ns: 1, oldest_rollup_ns: 1 },
    totals: zeroPoint, series: [zeroPoint], active_models: 1, active_tools: 1, next_cursor: null } }),
} };
test.each([
  ["/settings", "state_settings", "Default model", "Settings · General"],
  ["/settings/accounts", "account_list", "Claude · default", "Settings · Accounts"],
  ["/settings/telemetry", "telemetry_overview", "Model calls", "Settings · Telemetry"],
] as const)("%s shows no raw file names, keys, ids or addresses outside Details", async (path, read, loaded, title) => {
  await withApp("controller", { ...everySettingsPage, path }, async (app, _writes, requests) => {
    // the page's read has landed and rendered, whatever words the page uses for it
    await waitFor(() => expect(requests).toContain(read));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    const page = document.querySelector(".settings-place .module-frame")!;
    expect(visibleText(page).match(RAW_TOKENS)).toBeNull();
    await app.findAllByText(loaded);
    expect(document.title).toBe(title);
    // sentence case: every heading and button label starts with a capital (D2)
    const lower = [...page.querySelectorAll("h1, h2, h3, button, [role=switch], summary")].filter((node) => !node.closest("details") || node.tagName === "SUMMARY")
      .map((node) => node.getAttribute("aria-label") ?? node.textContent?.trim() ?? "").filter((text) => /^[a-z]/.test(text));
    expect(lower).toEqual([]);
  });
});

test("the settings shortcut in a chat goes to the Settings place; it opens no dialog", async () => {
  const assign = spyOn(location, "assign").mockImplementation(() => {});
  try {
    await withApp("controller", { attached: true }, async () => {
      await keydown(window, ",", { ctrlKey: !isMac, metaKey: isMac });
      expect(assign.mock.calls).toEqual([["/settings"]]);
      expect([...document.querySelectorAll("dialog")].filter((dialog) => dialog.open).length).toBe(0);
    });
  } finally { assign.mockRestore(); }
});
