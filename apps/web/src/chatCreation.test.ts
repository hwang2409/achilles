import { afterAll, afterEach, expect, spyOn, test } from "bun:test";
import { createChatCreationOwner, StaleCreation, type ChatCreationInput } from "./chatCreation";

class MemoryStorage {
  readonly values = new Map<string, string>();
  getItem(key: string) { return this.values.get(key) ?? null; }
  setItem(key: string, value: string) { this.values.set(key, value); }
  removeItem(key: string) { this.values.delete(key); }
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
      if (method === "session_settings" || method === "set_settings") return { model: "offline", approval_mode: "allow" };
      if (method === "status") return { state: "idle" };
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
  const input: ChatCreationInput = { client: client as never, pageId: "home", credential: "synthetic", cwd: "/tmp", mode: "allow" };
  return { sessions, rows, posts, postsReach, input, request };
}

const attach = async (sessionId: string) => ({ sessionId });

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
