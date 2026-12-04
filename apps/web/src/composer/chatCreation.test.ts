import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";
import { deliverChatMessage } from "../zeta/message";
import * as queues from "./chatQueues";
import { createComposerDelivery } from "./composerDelivery";
import { draftStore } from "./draftStore";
import { createChatCreationOwner, StaleCreation, type ChatCreationInput } from "./chatCreation";

class MemoryStorage {
  readonly values = new Map<string, string>();
  writes = 0;
  failWrite = 0;
  get length() { return this.values.size; }
  key(index: number) { return [...this.values.keys()][index] ?? null; }
  getItem(key: string) { return this.values.get(key) ?? null; }
  setItem(key: string, value: string) {
    this.writes += 1;
    if (this.writes === this.failWrite) throw new Error(`forced durable write ${this.writes}`);
    this.values.set(key, value);
  }
  removeItem(key: string) {
    this.writes += 1;
    if (this.writes === this.failWrite) throw new Error(`forced durable write ${this.writes}`);
    this.values.delete(key);
  }
}

const input = (client: object, map = false): ChatCreationInput => ({ client: client as never, pageId: "home", credential: "synthetic", cwd: "/tmp", ...(map ? { mapExpectedSessionId: null } : {}) });
const CONTROLLED_TIMEOUT_MS = 10_000;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((accept, decline) => { resolve = accept; reject = decline; });
  return { promise, resolve, reject };
}

async function waitBounded<T>(wait: Promise<T>, cancel: () => void, drain: () => Promise<unknown>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([wait, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("controlled wait timed out after 10 seconds")), CONTROLLED_TIMEOUT_MS); })]);
  } catch (caught) {
    cancel();
    await drain().catch(() => {});
    throw caught;
  } finally { if (timer) clearTimeout(timer); }
}

const quiet = spyOn(console, "error").mockImplementation(() => {});
afterEach(() => { quiet.mockClear(); });
afterAll(() => { quiet.mockRestore(); });

/** A synthetic zeta that numbers its sessions, and a server whose chat table ignores a repeated session (INSERT OR IGNORE). */
function fixture({ onNewSession = () => {}, failPosts = 0 }: { onNewSession?: () => void; failPosts?: number } = {}) {
  const sessions: string[] = [];
  const rows = new Set<string>();
  const posts: string[] = [];
  let failures = failPosts;
  let posted = () => {};
  const client = {
    features: [],
    request: async (method: string) => {
      if (method === "new_session") { sessions.push(`session-${sessions.length + 1}`); onNewSession(); return { session: { session_id: sessions.at(-1) } }; }
      throw new Error(`unexpected ${method}`);
    },
  };
  const request = (async (resource: string | URL | Request, init?: RequestInit) => {
    const url = String(resource);
    if (url !== "/api/pages/home/chats") throw new Error(`unexpected fetch ${url}`);
    const sessionId = (JSON.parse(String(init?.body)) as { session_id: string }).session_id;
    posts.push(sessionId);
    try {
      if (failures > 0) { failures -= 1; return new Response(null, { status: 503 }); }
      rows.add(sessionId);
      return new Response(null, { status: 200 });
    } finally { queueMicrotask(() => posted()); }
  }) as typeof fetch;
  // settles once the server answered `count` chat-row posts in total and the owner ran its follow-up writes, or after
  // 500 ms (the assertions after it then name what never arrived)
  const postsReach = (count: number) => new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 500);
    posted = () => { if (posts.length >= count) { clearTimeout(timer); setTimeout(resolve, 0); } };
    posted();
  });
  const input: ChatCreationInput = { client: client as never, pageId: "home", credential: "synthetic", cwd: "/tmp" };
  return { sessions, rows, posts, postsReach, input, request };
}

const attach = async (sessionId: string) => ({ sessionId });

test("new_session keeps Zeta's chosen approval mode instead of reapplying a captured default", async () => {
  const methods: string[] = [];
  const client = { request: async (method: string) => {
    methods.push(method);
    if (method === "new_session") return { session: { session_id: "synthetic" } };
    if (method === "session_settings") return { model: "offline", approval_mode: "ask" };
    if (method === "status") return { state: "idle" };
    if (method === "set_settings") return { model: "offline", approval_mode: "allow" };
    throw new Error(`unexpected ${method}`);
  } };
  const owner = createChatCreationOwner(new MemoryStorage(), fixture().request);
  const captured = { ...input(client), mode: "allow" as const };
  await owner.ensure({ input: captured, current: () => true, attach });
  expect(methods).not.toContain("set_settings");
});

test("a create that goes stale between new_session and the chat-row post still saves its session's chat row once", async () => {
  let shown = true;
  const zeta = fixture({ onNewSession: () => { shown = false; } });
  const owner = createChatCreationOwner(new MemoryStorage(), zeta.request);
  await expect(owner.ensure({ input: zeta.input, current: () => shown, attach })!).rejects.toBeInstanceOf(StaleCreation);
  await zeta.postsReach(1);
  expect(zeta.sessions).toEqual(["session-1"]);
  expect([...zeta.rows]).toEqual(["session-1"]);
  expect(zeta.posts).toEqual(["session-1"]);
  expect(owner.status("home").pending).toBeNull();
});

test("a stale create whose owed-list write throws still rejects with its own StaleCreation, and logs the write error", async () => {
  let shown = true;
  const zeta = fixture({ onNewSession: () => { shown = false; } });
  const storage = new MemoryStorage();
  const writeError = new Error("synthetic quota exceeded");
  const setItem = storage.setItem.bind(storage);
  storage.setItem = (key: string, value: string) => { if (key === "achilles-unregistered-chats") throw writeError; setItem(key, value); };
  await expect(createChatCreationOwner(storage, zeta.request).ensure({ input: zeta.input, current: () => shown, attach })!).rejects.toBeInstanceOf(StaleCreation);
  expect(quiet).toHaveBeenCalledWith("could not keep the chat of a stopped create", writeError);
});

test("a stale create whose chat-row post fails retries that row on the next create, with no second session for it", async () => {
  let shown = true;
  const zeta = fixture({ onNewSession: () => { shown = false; }, failPosts: 1 });
  const storage = new MemoryStorage();
  await expect(createChatCreationOwner(storage, zeta.request).ensure({ input: zeta.input, current: () => shown, attach })!).rejects.toBeInstanceOf(StaleCreation);
  await zeta.postsReach(1);
  expect(zeta.posts).toEqual(["session-1"]);
  expect(zeta.rows.size).toBe(0);
  // a reload: a new owner on the same browser storage. its create first saves the stopped create's row
  shown = true;
  const reloaded = createChatCreationOwner(storage, zeta.request);
  const attached = await reloaded.ensure({ input: zeta.input, current: () => true, attach })!;
  await zeta.postsReach(3);
  expect(attached.sessionId).toBe("session-2");
  expect(zeta.sessions).toEqual(["session-1", "session-2"]);
  expect([...zeta.rows].sort()).toEqual(["session-1", "session-2"]);
  expect(zeta.posts.filter((id) => id === "session-1")).toEqual(["session-1", "session-1"]);
  // nothing is owed any more: a later create posts only its own row
  shown = true;
  const later = fixture();
  await createChatCreationOwner(storage, later.request).ensure({ input: later.input, current: () => true, attach })!;
  expect(later.posts).toEqual(later.sessions);
});

test("start over after a failed chat-row post still saves the created session's chat row, and creates no second session", async () => {
  const zeta = fixture({ failPosts: 1 });
  const owner = createChatCreationOwner(new MemoryStorage(), zeta.request);
  await expect(owner.ensure({ input: zeta.input, current: () => true, attach })!).rejects.toThrow("could not save chat (503)");
  expect(owner.status("home").pending).toMatchObject({ sessionId: "session-1", stage: "created" });
  owner.discard("home");
  await zeta.postsReach(2);
  expect(zeta.sessions).toEqual(["session-1"]);
  expect([...zeta.rows]).toEqual(["session-1"]);
  expect(owner.status("home").pending).toBeNull();
});

test("a failed chat-row post then retry saves one row for the one created session", async () => {
  const zeta = fixture({ failPosts: 1 });
  const owner = createChatCreationOwner(new MemoryStorage(), zeta.request);
  await expect(owner.ensure({ input: zeta.input, current: () => true, attach })!).rejects.toThrow("could not save chat (503)");
  const attached = await owner.ensure({ input: zeta.input, current: () => true, attach })!;
  expect(attached.sessionId).toBe("session-1");
  expect(zeta.sessions).toEqual(["session-1"]);
  expect(zeta.posts).toEqual(["session-1", "session-1"]);
  expect([...zeta.rows]).toEqual(["session-1"]);
});

describe("chat creation lifecycle", () => {
  const cases: { name: string; cancel?: string; fail?: string; failWrite?: number; restart?: boolean;
    duplicate?: boolean; doubleEnter?: boolean; pendingMode?: boolean; pendingModeWriteFailure?: boolean;
    reopen?: boolean; turnOff?: boolean; reloadAt?: string; pageSwitch?: boolean }[] = [
    { name: "success" },
    { name: "cancel while creating", cancel: "new_session" },
    { name: "cancel while registering", cancel: "register" },
    { name: "cancel while mapping", cancel: "map" },
    { name: "cancel while attaching", cancel: "attach" },
    { name: "cancel while applying create mode", cancel: "mode", pendingMode: true },
    { name: "cancel while handing ready state to the ui", cancel: "publish" },
    { name: "create fails", fail: "new_session" },
    { name: "attach fails", fail: "attach" },
    { name: "create mode apply fails", fail: "mode", pendingMode: true },
    { name: "ready hand-off fails", fail: "publish" },
    { name: "created-state write fails", failWrite: 1 },
    { name: "registered-state write fails", failWrite: 2 },
    { name: "mapped-state write fails", failWrite: 3 },
    { name: "attached-state write fails", failWrite: 4 },
    { name: "pending-record clear fails", failWrite: 5 },
    { name: "pending-mode write fails", pendingMode: true, pendingModeWriteFailure: true },
    { name: "pending-mode clear fails", failWrite: 7, pendingMode: true },
    { name: "mode-applied record clear fails", failWrite: 8, pendingMode: true },
    { name: "reload after attach failure", fail: "attach", restart: true },
    { name: "duplicate input joins one operation", duplicate: true },
    { name: "double Enter creates and delivers once", doubleEnter: true },
    { name: "pending create mode is applied before ready", pendingMode: true },
    { name: "pending create mode is visible after reopen", pendingMode: true, reopen: true },
    { name: "pending create mode can be turned off after reopen", pendingMode: true, reopen: true, turnOff: true },
    // the page loads again during the first message's create (a reload, or a sidebar page and Back): the old page's send died
    ...(["new_session", "register", "map", "attach", "mode"] as const).flatMap((stage) => [false, true].map((pageSwitch) => (
      { name: `${pageSwitch ? "page switch and back" : "reload"} during ${stage} keeps the first message unsent`, reloadAt: stage, pageSwitch, pendingMode: stage === "mode" }))),
  ];
  test.each(cases)("$name", async ({ cancel, fail, failWrite, restart, duplicate, doubleEnter, pendingMode, pendingModeWriteFailure, reopen, turnOff, reloadAt, pageSwitch }) => {
    const storage = new MemoryStorage();
    let sessions = 0; let registrations = 0; let mappings = 0; let attaches = 0; let modes = 0; let publishes = 0; let deliveries = 0;
    const appliedModes: boolean[] = [];
    let failed = false;
    const reached = deferred<void>();
    const gate = deferred<void>();
    let reloadBlocked = false;
    const sent: string[] = [];
    const step = async (name: string) => {
      if (cancel === name || (reloadAt === name && !reloadBlocked)) { reloadBlocked = true; reached.resolve(); await gate.promise; }
      if (fail === name && !failed) { failed = true; throw new Error(`forced ${name} failure`); }
    };
    const client = {
      features: ["session_mcp_bindings", "session_replay_seq"],
      request: async (method: string, params?: unknown) => {
        await step(method);
        if (method === "new_session") { sessions += 1; return { session: { session_id: "owned-session" } }; }
        if (method === "resume") { await step("attach"); attaches += 1; return { session: { name: "" } }; }
        if (method === "session_settings") return { model: "offline", approval_mode: "ask" };
        if (method === "session_history_and_subscribe") return { messages: [], next_before: null, status: { state: "idle", pending_approvals: [] } };
        if (method === "status") return { session: { session_id: "owned-session" }, state: "idle" };
        if (method === "send") { deliveries += 1; sent.push((params as { text?: string })?.text ?? ""); return { accepted: true }; }
        throw new Error(`unexpected ${method}`);
      },
      replay: async (_id: string, refresh: () => Promise<unknown[]>) => { await refresh(); return { store: { getState: () => ({ outline: [] }), resync() {} }, release() {} }; },
      replayRevision: () => 1,
      finishReplay: () => true,
    };
    const fetcher = (async (resource: string | URL | Request) => {
      const url = String(resource);
      const name = url.endsWith("/chats") ? "register" : "map";
      await step(name);
      if (name === "register") registrations += 1; else mappings += 1;
      return new Response(null, { status: 200 });
    }) as typeof fetch;
    if (pendingMode) {
      const modeOwner = createChatCreationOwner(storage, fetcher);
      if (pendingModeWriteFailure) {
        storage.failWrite = 1;
        expect(() => modeOwner.setCreateMode("home", true)).toThrow("forced durable write 1");
        storage.failWrite = 0;
      }
      modeOwner.setCreateMode("home", true);
    }
    storage.failWrite = failWrite ?? 0;
    let owner = createChatCreationOwner(storage, fetcher);
    const applyMode = async <T,>(attached: T, enabled: boolean) => {
      await step("mode"); modes += 1; appliedModes.push(enabled); return attached;
    };
    const publish = async () => { await step("publish"); publishes += 1; };
    if (reloadAt) {
      const message = `${reloadAt}${pageSwitch ? " page" : ""} first message PINEAPPLE`;
      const previousStorage = globalThis.localStorage;
      // the unsent rows live in the browser storage, the same one each page load sees
      Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true, writable: true });
      let oldPageAlive = true;
      // the old page: Enter in the new-chat box starts the create with the first message, then the page goes away mid-step
      const oldBox = queues.createChatQueues().open("new:home", {
        state: "idle", defaultValue: message, onDraftChange() {}, onDraftSubmit() {},
        onSubmit: async () => { await owner.ensure({ input: input(client, true), current: () => oldPageAlive, attach: async (sessionId) => { await step("attach"); return { sessionId }; }, applyCreateMode: applyMode, publishReady: publish }); },
      });
      const detachOld = oldBox.attach();
      const oldPage = oldBox.submit();
      // each page load has its own owners; the last one is the page the user acts on
      let pageOwner = owner;
      const load = async (key: string) => {
        pageOwner = createChatCreationOwner(storage, fetcher);
        const resumed = await pageOwner.ensure({ input: { ...input(client, true), pageId: key }, current: () => true, create: false,
          attach: async (sessionId) => { await step("attach"); return { sessionId }; }, applyCreateMode: applyMode });
        return resumed ? { phase: "ready", ...resumed } : { phase: "empty" };
      };
      try {
        await waitBounded(reached.promise, () => gate.resolve(), () => oldPage);
        oldPageAlive = false;
        if (pageSwitch) expect((await load("other")).phase).toBe("empty");
        const opened = await load("home");
        // no record before new_session answers: the page opens empty, the row in its new-chat box; else the created chat takes it
        const box = reloadAt === "new_session" ? "new:home" : "owned-session";
        expect(opened).toMatchObject(reloadAt === "new_session" ? { phase: "empty" } : { phase: "ready", sessionId: "owned-session" });
        const delivery = queues.createChatQueues().open(box, {
          state: "idle", defaultValue: draftStore.get(box),
          onDraftChange() {}, onDraftSubmit() {},
          onSubmit: async (text, _intent, track) => {
            const target = box === "owned-session" ? { sessionId: box } : await pageOwner.ensure({ input: input(client, true), current: () => true, attach: async (sessionId) => ({ sessionId }) })!;
            await deliverChatMessage(client as never, target.sessionId, text, `delivery-${reloadAt}`, false, track, async () => undefined);
          },
        });
        const detach = delivery.attach();
        try {
          // shown as its own failed row, not in the box, and not sent until the user retries it
          expect(delivery.getModel().queue).toMatchObject([{ text: message, failed: queues.NOT_SENT }]);
          expect(delivery.getModel().draft).toBe("");
          await new Promise((resolve) => setTimeout(resolve, 20));
          expect(deliveries).toBe(0);
          await delivery.retry(delivery.getModel().queue[0]!.id);
          expect(sent).toEqual([message]);
          expect(delivery.getModel().queue).toEqual([]);
        } finally { detach(); }
      } finally {
        detachOld(); gate.resolve(); await oldPage.catch(() => {});
        Object.defineProperty(globalThis, "localStorage", { value: previousStorage, configurable: true, writable: true });
      }
      return;
    }
    const run = () => owner.ensure({
      input: input(client, true), current: () => true,
      attach: async (sessionId) => { await step("attach"); attaches += 1; return { sessionId }; },
      applyCreateMode: applyMode, publishReady: publish,
    })!;
    if (reopen) {
      owner = createChatCreationOwner(storage, fetcher);
      expect(owner.status("home").createMode).toBe(true);
      if (turnOff) owner.setCreateMode("home", false);
    }
    if (doubleEnter) {
      const delivery = createComposerDelivery({
        state: "idle",
        defaultValue: "first draft",
        onDraftChange() {},
        onDraftSubmit() {},
        onSubmit: async (text, _intent, track) => {
          const attached = await run();
          await deliverChatMessage(client as never, attached.sessionId, text, "one-delivery-id", false, track, async () => undefined);
        },
      });
      const detach = delivery.attach();
      try { await Promise.all([delivery.submit(), delivery.submit()]); } finally { detach(); }
    }
    const first = doubleEnter ? Promise.resolve({ sessionId: "owned-session" }) : run();
    if (cancel) {
      try {
        await waitBounded(reached.promise, () => gate.resolve(), () => first);
        const joined = run();
        expect(joined).toBe(first);
        gate.resolve();
        await Promise.all([first, joined]);
      } finally { gate.resolve(); await first.catch(() => {}); }
    } else if (fail || failWrite) {
      await expect(first).rejects.toThrow("forced");
      storage.failWrite = 0;
      if (restart) owner = createChatCreationOwner(storage, fetcher);
      await run();
    } else if (duplicate) {
      const joined = run();
      expect(joined).toBe(first);
      await Promise.all([first, joined]);
    } else await first;

    expect(sessions).toBe(fail === "new_session" ? 1 : 1);
    expect(registrations).toBe(1);
    expect(mappings).toBe(1);
    expect(attaches).toBe(fail === "mode" || fail === "publish" || (failWrite !== undefined && failWrite >= 4) ? 2 : 1);
    expect(publishes).toBe(1);
    expect(modes).toBe(pendingMode ? (failWrite === 7 ? 2 : 1) : 0);
    expect(appliedModes.at(-1)).toBe(pendingMode ? !turnOff : undefined);
    expect(deliveries).toBe(doubleEnter ? 1 : 0);
    expect(owner.status("home")).toMatchObject({ pending: null, error: null, createMode: undefined });
  }, CONTROLLED_TIMEOUT_MS + 5_000);
});
