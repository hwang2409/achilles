import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { ZetaError, type ZetaDiscovery } from "@fulcrum/zeta";
import { createConnection, MOVE_DELAY_MS } from "./connection";

// a page controller registers the pages project; old chats then move on their own controller socket
const PROJECT = "p_" + "a".repeat(32);
const discovery = { url: "ws://127.0.0.1:8765", controller_token: "c", observer_token: "o", origins: [], pages_root: "/synthetic/pages" } as ZetaDiscovery;
type Call = { method: string; params: Record<string, unknown> };
type Answer = (call: Call) => unknown;

const joined = (id: string) => ({ kind: "output", text: `project: achilles pages (${PROJECT})\nroot: /synthetic/pages\nmemory: none` });
const rpc = (code: number, data?: unknown) => { throw Object.assign(new Error(`rpc ${code}`), { code, data }); };

let posts: unknown[] = [];
let answers: unknown[] = [];
const fetchSpy = spyOn(globalThis, "fetch");
const warn = spyOn(console, "warn").mockImplementation(() => {});
const info = spyOn(console, "info").mockImplementation(() => {});
beforeEach(() => {
  posts = []; answers = [];
  fetchSpy.mockImplementation((async (url: string, init?: RequestInit) => {
    posts.push({ url, body: JSON.parse(String(init?.body)) });
    return new Response(JSON.stringify(answers.shift() ?? { done: true }), { status: 200 });
  }) as typeof fetch);
});
afterEach(() => { warn.mockClear(); info.mockClear(); });
afterAll(() => { fetchSpy.mockRestore(); warn.mockRestore(); info.mockRestore(); });

async function flush(times = 60) {
  for (let i = 0; i < times; i++) await new Promise((resolve) => setImmediate(resolve));
}

/** One page load: the page socket answers project_init; every later socket is a migration socket. */
async function connectOnce(answer: Answer, { features = ["project_init_v1"], closeError = false } = {}) {
  const calls: Call[] = [];
  const opened: Array<readonly string[] | undefined> = [];
  const delays: number[] = [];
  let closes = 0;
  const page = {
    features,
    async request(method: string, params: Record<string, unknown>) { calls.push({ method, params }); return { data: { project_id: PROJECT } }; },
    onClose() { return () => {}; },
    close() {},
  };
  const migration = {
    features: [],
    async request(method: string, params: Record<string, unknown>) { const call = { method, params }; calls.push(call); return answer(call); },
    onClose() { return () => {}; },
    close() { closes++; if (closeError) throw new Error("close failed"); },
  };
  const connection = createConnection({
    origin: "http://localhost", discover: async () => discovery,
    connect: async (_d, _role, _opened, wanted) => { opened.push(wanted); return (opened.length === 1 ? page : migration) as never; },
    // the move waits so the page opens its own chat first; run that pause at once
    setTimer: (callback, ms) => { delays.push(ms); if (ms === MOVE_DELAY_MS) callback(); return delays.length; }, clearTimer: () => {},
  });
  await flush();
  connection.stop();
  return { calls: calls.filter((call) => call.method !== "project_init"), opened, delays, closes: () => closes };
}

const ok: Answer = (call) => call.method === "slash_run" ? joined(String(call.params.session_id)) : { session: {} };

test("an old project-less page chat joins the pages project after the server backed it up", async () => {
  answers = [{ sessions: ["s1"], backup: "/b/pre-project-migration-x" }, { done: true }];
  const { calls, opened, delays, closes } = await connectOnce(ok);
  expect(delays).toContain(MOVE_DELAY_MS);
  expect(calls).toEqual([
    { method: "resume", params: { session_id: "s1" } },
    { method: "slash_run", params: { session_id: "s1", text: "/project init" } },
  ]);
  // its own socket, with no feature that lets it attach a held or running session
  expect(opened).toEqual([undefined, ["multi_controller"]]);
  expect(closes()).toBe(1);
  // first: back up and name; second: nothing is left, so the server writes its done marker
  expect(posts).toEqual([
    { url: "/api/zeta/project-migration", body: { project_id: PROJECT } },
    { url: "/api/zeta/project-migration", body: { project_id: PROJECT } },
  ]);
  expect(warn).not.toHaveBeenCalled();
});

test("a chat in use is skipped and joins on a later connect", async () => {
  answers = [{ sessions: ["held", "other-process", "free"] }];
  const first = await connectOnce((call) => {
    if (call.method === "resume" && call.params.session_id === "held") return rpc(-32014, { code: "session_controlled" });
    if (call.method === "resume" && call.params.session_id === "other-process") return rpc(-32004, { code: "session_owned" });
    return ok(call);
  });
  expect(first.calls.map((call) => `${call.method} ${call.params.session_id}`)).toEqual([
    "resume held", "resume other-process", "resume free", "slash_run free",
  ]);
  // something is left: no done marker request
  expect(posts.length).toBe(1);
  expect(warn).not.toHaveBeenCalled();

  answers = [{ sessions: ["held", "other-process"] }, { done: true }];
  const later = await connectOnce(ok);
  expect(later.calls.map((call) => `${call.method} ${call.params.session_id}`)).toEqual([
    "resume held", "slash_run held", "resume other-process", "slash_run other-process",
  ]);
  expect(posts.length).toBe(3);
});

test("a second run after the move changes nothing: no socket, no zeta call", async () => {
  answers = [{ done: true }];
  const { calls, opened } = await connectOnce(ok);
  expect(calls).toEqual([]);
  expect(opened).toEqual([undefined]);
  expect(posts.length).toBe(1);
});

test("an older zeta without project_init_v1 gets no migration at all", async () => {
  const { calls, opened } = await connectOnce(ok, { features: [] });
  expect(calls).toEqual([]);
  expect(opened).toEqual([undefined]);
  expect(posts).toEqual([]);
});

test("a backup refusal from achilles logs the repair reason and opens no migration socket", async () => {
  const reason = "Permission denied: /synthetic/backup";
  answers = [{ refused: reason }];
  const { calls, opened } = await connectOnce(ok);
  expect(calls).toEqual([]);
  expect(opened).toEqual([undefined]);
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining(reason));
});

test("a per-chat failure is logged once and does not stop the rest", async () => {
  answers = [{ sessions: ["broken", "refusing", "fine"] }];
  const { calls, closes } = await connectOnce((call) => {
    if (call.params.session_id === "broken") return rpc(-32000);
    if (call.method === "slash_run" && call.params.session_id === "refusing") return { kind: "output", text: "could not initialize project: refused" };
    return ok(call);
  }, { closeError: true });
  expect(calls.map((call) => `${call.method} ${call.params.session_id}`)).toEqual([
    "resume broken", "resume refusing", "slash_run refusing", "resume fine", "slash_run fine",
  ]);
  expect(closes()).toBe(1);
  const lines = warn.mock.calls.map((args) => String(args[0]));
  expect(lines.filter((line) => line.includes("old chat broken")).length).toBe(1);
  expect(lines.filter((line) => line.includes("old chat refusing")).length).toBe(1);
  // the close error is logged, and the results above still count
  expect(lines.filter((line) => line.includes("did not close")).length).toBe(1);
  expect(String(info.mock.calls[0]?.[0])).toContain("moved 1 old chats");
  // the failed ones go back to the server, which names them last from now on; no done marker request
  expect(posts).toEqual([
    { url: "/api/zeta/project-migration", body: { project_id: PROJECT } },
    { url: "/api/zeta/project-migration", body: { project_id: PROJECT, failed: ["broken", "refusing"] } },
  ]);
});

test("a socket that closes mid-run leaves the rest for the next connect", async () => {
  answers = [{ sessions: ["a", "b", "c"] }];
  const { calls } = await connectOnce((call) => {
    if (call.params.session_id === "b") throw new ZetaError("closed", 1006);
    return ok(call);
  });
  expect(calls.map((call) => `${call.method} ${call.params.session_id}`)).toEqual(["resume a", "slash_run a", "resume b"]);
  expect(posts.length).toBe(1);
});

test("a server that does not know serve's zeta home answers quietly, once per page load", async () => {
  answers = [{ not_configured: "ACHILLES_ZETA_HOME is not set" }];
  const closers: Array<() => void> = [];
  const retries: Array<() => void> = [];
  let inits = 0;
  const page = () => ({
    features: ["project_init_v1"],
    async request() { inits++; return { data: { project_id: PROJECT } }; },
    onClose(listener: () => void) { closers.push(listener); return () => {}; },
    close() {},
  });
  const connection = createConnection({
    origin: "http://localhost", discover: async () => discovery,
    connect: async (_d, _role, _opened, wanted) => { if (wanted) throw new Error("no migration socket expected"); return page() as never; },
    // deferred like a real timer, so the move timer is clear again before the reconnect
    setTimer: (callback, ms) => { if (ms === MOVE_DELAY_MS) queueMicrotask(callback); else if (ms < 15_000) retries.push(callback); return 1; },
    clearTimer: () => {},
  });
  try {
    await flush();
    closers.at(-1)?.(); // the page socket drops and reconnects: project_init runs again
    retries.splice(0).forEach((retry) => retry());
    await flush();
    expect(inits).toBe(2);
    expect(posts.length).toBe(1);
    expect(warn).not.toHaveBeenCalled();
  } finally { connection.stop(); }
});
