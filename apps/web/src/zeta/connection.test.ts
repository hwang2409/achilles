import { describe, expect, spyOn, test } from "bun:test";
import { ZetaError, type ZetaDiscovery } from "@fulcrum/zeta";
import { approvalHello, createConnection, FEATURES, isObserverPresentation, TAKEOVER_FAILED, type ConnectionDeps, type ConnectionState } from "./connection";
import { PROJECT_INIT_FEATURE } from "./project";

const discovery: ZetaDiscovery = { url: "ws://127.0.0.1:8765", controller_token: "c", observer_token: "o", origins: [] };

async function flush(times = 20) {
  for (let i = 0; i < times; i++) await new Promise((resolve) => setImmediate(resolve));
}

test("negotiates tool approval origin without changing the wire data", () => {
  expect(FEATURES).toContain("tool_approval_origin");
});

test("observer presentation is server-derived, not a synonym for read-only", () => {
  const states: ConnectionState[] = [
    { phase: "connecting", attempt: 0, lost: false },
    { phase: "not_running", attempt: 1, retryAt: 1, lost: false },
    { phase: "auth_failed", reason: "rejected", origins: [], attempt: 1, retryAt: 1, lost: false },
    { phase: "incompatible", attempt: 1, retryAt: 1, lost: false },
    { phase: "dropped", attempt: 1, retryAt: 1, lost: true },
  ];
  for (const state of states) expect(isObserverPresentation(state, true)).toBe(false);
  expect(isObserverPresentation({ phase: "connected", authority: "controller" }, true)).toBe(false);
  expect(isObserverPresentation({ phase: "connected", authority: "observer" }, true)).toBe(true);
});

test("startup and offline failures never retain observer presentation", async () => {
  const offline = createConnection({ origin: "http://localhost", discover: async () => null });
  await flush();
  expect(offline.state.phase).toBe("not_running");
  expect(offline.observerPresentation).toBe(false);
  offline.stop();

  const rejected = createConnection({ origin: "http://localhost", discover: async () => discovery, connect: async () => { throw new ZetaError("connect_failed"); } });
  await flush();
  expect(rejected.state.phase).toBe("auth_failed");
  expect(rejected.observerPresentation).toBe(false);
  rejected.stop();
});

const refused = /^zeta is still full at .{1,15}\.$/;

describe("createConnection controller capacity vs version mismatch", () => {
  test("falls back to a live observer and remains live when take-control is still busy", async () => {
    const roles: string[] = [];
    let released = false;
    let closeObserver = () => {};
    let observerCloses = 0;
    const observer = { onClose(callback: () => void) { closeObserver = callback; }, close() { observerCloses++; closeObserver(); } };
    const controller = { onClose() {}, close() {} };
    const connect = async (_discovery: ZetaDiscovery, role: "controller" | "observer") => {
      roles.push(role);
      if (role === "controller" && !released) throw new ZetaError("busy", -32001);
      return (role === "observer" ? observer : controller) as never;
    };
    const connection = createConnection({ origin: "http://localhost", discover: async () => discovery, connect });
    try {
      await flush();
      expect(connection.state).toEqual({ phase: "connected", authority: "observer" });
      expect<unknown>(connection.client).toBe(observer);
      expect(connection.observerPresentation).toBe(true);
      expect(isObserverPresentation(connection.state, connection.observerPresentation)).toBe(true);
      const states = [connection.state];
      const unsubscribe = connection.subscribe(() => states.push(connection.state));
      const result = await connection.takeControl();
      unsubscribe();
      expect(states.filter((state) => state.phase !== "connected" || state.authority !== "observer")).toEqual([]);
      expect(result).toMatch(refused);
      expect<unknown>(connection.client).toBe(observer);
      expect(observerCloses).toBe(0);
      // an observer reconnect tries controller first, and falls back again while zeta is still full
      closeObserver();
      connection.retryNow();
      await flush();
      expect(connection.state).toEqual({ phase: "connected", authority: "observer" });
      released = true;
      await connection.takeControl();
      expect(connection.state).toEqual({ phase: "connected", authority: "controller" });
      expect<unknown>(connection.client).toBe(controller);
      expect(observerCloses).toBe(1);
      expect(roles).toEqual(["controller", "observer", "controller", "controller", "observer", "controller"]);
    } finally { connection.stop(); }
  });

  test("every tab connects and reconnects as controller, and takeControl on a controller does nothing", async () => {
    const roles: string[] = [];
    let drop = () => {};
    const client = { onClose(callback: () => void) { drop = callback; }, close() {} };
    const connection = createConnection({
      origin: "http://localhost",
      discover: async () => discovery,
      connect: async (_discovery, role) => { roles.push(role); return client as never; },
    });
    try {
      await flush();
      expect(connection.state).toEqual({ phase: "connected", authority: "controller" });
      expect<unknown>(connection.client).toBe(client);
      expect(connection.observerPresentation).toBe(false);
      expect(await connection.takeControl()).toBeNull();
      expect(roles).toEqual(["controller"]);
      drop();
      connection.retryNow();
      await flush();
      expect(roles).toEqual(["controller", "controller"]);
      expect(connection.state).toEqual({ phase: "connected", authority: "controller" });
    } finally { connection.stop(); }
  });

  // zeta's serve protocol (docs/serve-protocol.md) sends -32001 "connection_capacity" when a second controller
  // connects (the second-tab case) and -32002 "protocol_mismatch" for a real version mismatch. @fulcrum/zeta
  // surfaces these as ZetaError kinds "busy" and "version_mismatch". The two must not collapse into one state.
  test("a second controller (-32001, busy) is reported as controller-taken, not a version mismatch", async () => {
    const connection = createConnection({
      origin: "http://localhost",
      discover: async () => discovery,
      connect: async () => { throw new ZetaError("busy", -32001); },
    });
    await flush();
    expect(connection.state.phase).toBe("controller_taken");
    connection.stop();
  });

  test("a real version mismatch (-32002) is still reported as incompatible", async () => {
    const connection = createConnection({
      origin: "http://localhost",
      discover: async () => discovery,
      connect: async () => { throw new ZetaError("version_mismatch", -32002); },
    });
    await flush();
    expect(connection.state.phase).toBe("incompatible");
    connection.stop();
  });

  test("role matrix keeps observer fallback limited to capacity busy", async () => {
    const roles: string[] = [];
    const connection = createConnection({ origin: "http://localhost", discover: async () => discovery, connect: async (_d, role) => { roles.push(role); throw new ZetaError("version_mismatch", -32002); } });
    await flush();
    expect(connection.state.phase).toBe("incompatible");
    expect(roles).toEqual(["controller"]);
    connection.stop();
  });
});

test("settles discovery throw and start hints as not running", async () => {
  for (const discover of [async () => { throw new Error("offline"); }, async () => ({ start: "zeta serve" })]) {
    const connection = createConnection({ origin: "http://localhost", discover });
    await flush();
    expect(connection.state.phase).toBe("not_running");
    expect(connection.state).toHaveProperty("attempt", 1);
    connection.stop();
  }
});

test("settles a controller hello timeout with injected timers", async () => {
  const timers: Array<() => void> = [];
  const connection = createConnection({
    origin: "http://localhost",
    discover: async () => discovery,
    connect: async () => await new Promise<never>(() => {}),
    helloTimeoutMs: 25,
    setTimer: (callback) => { timers.push(callback); return callback; },
    clearTimer: () => {},
  });
  await flush();
  expect(timers).toHaveLength(1);
  timers[0]!();
  await flush();
  expect(connection.state.phase).toBe("unresponsive");
  expect(connection.state).toMatchObject({ attempt: 1, lost: false });
  connection.stop();
});

describe("connection role and terminal matrix", () => {
  const terminalCases: Array<Pick<ConnectionDeps, "discover" | "connect"> & { name: string; discovery?: ZetaDiscovery; phase: ConnectionState["phase"]; roles: string[] }> = [
    { name: "discovery failure", discover: async () => null, connect: undefined, phase: "not_running", roles: [] },
    { name: "known origin rejection", discovery: { ...discovery, origins: ["https://other.example"] }, connect: undefined, phase: "auth_failed", roles: [] },
    { name: "rejected controller only", discovery, connect: async (_d: ZetaDiscovery, role: "controller" | "observer") => { expect(role).toBe("controller"); throw new ZetaError("connect_failed"); }, phase: "auth_failed", roles: ["controller"] },
    { name: "controller success", discovery, connect: async (_d: ZetaDiscovery, role: "controller" | "observer") => { expect(role).toBe("controller"); return { onClose() {}, close() {} } as never; }, phase: "connected", roles: ["controller"] },
    { name: "controller busy then observer success", discovery, connect: async (_d: ZetaDiscovery, role: "controller" | "observer") => role === "controller" ? Promise.reject(new ZetaError("busy", -32001)) : ({ onClose() {}, close() {} } as never), phase: "connected", roles: ["controller", "observer"] },
  ];

  for (const row of terminalCases) test(row.name, async () => {
    const roles: string[] = [];
    const connection = createConnection({
      origin: "http://localhost",
      discover: row.discovery ? async () => row.discovery! : row.discover,
      connect: row.connect ? async (discovery, role) => { roles.push(role); return row.connect!(discovery, role); } : undefined,
    });
    await flush();
    expect(connection.state.phase).toBe(row.phase);
    expect(roles).toEqual(row.roles);
    connection.stop();
  });

  test("both busy, then retry prefers the freed controller slot", async () => {
    const roles: string[] = [];
    let released = false;
    const connection = createConnection({
      origin: "http://localhost",
      discover: async () => discovery,
      connect: async (_d, role) => {
        roles.push(role);
        if (!released || role === "observer") throw new ZetaError("busy", -32001);
        return { onClose() {}, close() {} } as never;
      },
    });
    try {
      await flush();
      expect(connection.state.phase).toBe("controller_taken");
      expect(roles).toEqual(["controller", "observer"]);
      released = true;
      connection.retryNow();
      await flush();
      expect(roles).toEqual(["controller", "observer", "controller"]);
      expect(connection.state).toEqual({ phase: "connected", authority: "controller" });
    } finally { connection.stop(); }
  });
});

describe("withControl runs on the controller, and an observer takes control once and keeps it", () => {
  type Row = { name: string; start: "controller" | "observer"; slotFree: boolean; read: "ok" | "fails"; result: "value" | "error" | "refused"; reads: number; hellos: string[]; end: "controller" | "observer" };
  test.each<Row>([
    { name: "controller tab -> read runs on the same socket", start: "controller", slotFree: true, read: "ok", result: "value", reads: 1, hellos: ["controller"], end: "controller" },
    { name: "controller tab, read fails -> error, still controller", start: "controller", slotFree: true, read: "fails", result: "error", reads: 1, hellos: ["controller"], end: "controller" },
    { name: "observer tab, slot free -> takes control, reads, keeps control", start: "observer", slotFree: true, read: "ok", result: "value", reads: 1, hellos: ["controller", "observer", "controller"], end: "controller" },
    { name: "observer tab, zeta full -> refused, no read sent", start: "observer", slotFree: false, read: "ok", result: "refused", reads: 0, hellos: ["controller", "observer", "controller"], end: "observer" },
  ])("$name", async ({ start, slotFree, read, result, reads, hellos, end }) => {
    const roles: string[] = [];
    let full = start === "observer";
    const connection = createConnection({
      origin: "http://localhost",
      discover: async () => discovery,
      connect: async (_discovery, role) => {
        roles.push(role);
        if (role === "controller" && full) throw new ZetaError("busy", -32001);
        return { onClose() {}, close() {} } as never;
      },
    });
    try {
      await flush();
      expect(connection.state).toEqual({ phase: "connected", authority: start });
      if (start === "observer") full = !slotFree;
      const sent: string[] = [];
      const outcome = await connection.withControl(async (client) => {
        sent.push((client as unknown as { authority: string }).authority);
        if (read === "fails") throw new Error("read failed");
        return "text";
      }).then((value) => "refused" in value ? "refused" : "value", () => "error");
      expect(outcome).toBe(result);
      expect(sent).toEqual(Array(reads).fill("controller"));
      expect(roles).toEqual(hellos);
      expect(connection.state).toEqual({ phase: "connected", authority: end });
    } finally { connection.stop(); }
  });
});

test("asks zeta for project_init", () => {
  expect(FEATURES).toContain(PROJECT_INIT_FEATURE);
});

// fulcrum's close: pending requests reject, and only the close listeners present at that moment run
function closableClient() {
  const listeners = new Set<() => void>();
  const pending = new Set<(error: Error) => void>();
  let closes = 0;
  return {
    features: [PROJECT_INIT_FEATURE],
    get closes() { return closes; },
    get pendingRequests() { return pending.size; },
    request() { return new Promise((_, reject) => { pending.add(reject); }); },
    onClose(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    close() {
      if (closes++) return;
      pending.forEach((reject) => reject(new ZetaError("closed", 1006)));
      pending.clear();
      [...listeners].forEach((listener) => listener());
    },
  };
}

test("a socket that closes during project_init is not connected, and a reconnect follows", async () => {
  const clients: Array<ReturnType<typeof closableClient>> = [];
  const timers: Array<() => void> = [];
  const withRoot = { ...discovery, pages_root: "/synthetic/pages" } as ZetaDiscovery;
  const connection = createConnection({
    origin: "http://localhost", discover: async () => withRoot,
    connect: async () => { const next = closableClient(); clients.push(next); return next as never; },
    setTimer: (callback) => { timers.push(callback); return timers.length; }, clearTimer: () => {},
  });
  try {
    await flush();
    expect(clients[0].pendingRequests).toBe(1);
    clients[0].close();
    await flush();
    expect(connection.state.phase).toBe("dropped");
    expect(connection.client).toBeNull();
    timers.at(-1)!();
    await flush();
    expect(clients.length).toBe(2);
    expect(connection.state.phase).toBe("connecting");
  } finally { connection.stop(); }
});

test("a controller that closes during project_init on take-control keeps the live observer", async () => {
  let full = true;
  const observer = closableClient();
  let controller: ReturnType<typeof closableClient> | null = null;
  const withRoot = { ...discovery, pages_root: "/synthetic/pages" } as ZetaDiscovery;
  const connection = createConnection({
    origin: "http://localhost", discover: async () => withRoot,
    connect: async (_d: ZetaDiscovery, role: "controller" | "observer") => {
      if (role === "observer") return observer as never;
      if (full) throw new ZetaError("busy", -32001);
      controller = closableClient();
      return controller as never;
    },
  });
  try {
    await flush();
    expect(connection.state).toEqual({ phase: "connected", authority: "observer" });
    full = false;
    const outcome = connection.takeControl();
    await flush();
    expect(controller!.pendingRequests).toBe(1);
    controller!.close();
    expect(await outcome).toBe(TAKEOVER_FAILED);
    expect(connection.state).toEqual({ phase: "connected", authority: "observer" });
    expect(connection.client).toBe(observer as never);
    expect(observer.closes).toBe(0);
  } finally { connection.stop(); }
});

test("a controller registers the pages root as a zeta project before the page sees it connected", async () => {
  const calls: Array<{ method: string; params: unknown }> = [];
  let release = () => {};
  const client = {
    features: ["project_init_v1"],
    request(method: string, params: unknown) {
      calls.push({ method, params });
      return new Promise((resolve) => { release = () => resolve({ data: { project_id: "p_pages", name: "achilles pages", root: "/synthetic/pages", created: true } }); });
    },
    onClose() { return () => {}; },
    close() {},
  };
  const withRoot = { ...discovery, pages_root: "/synthetic/pages" } as ZetaDiscovery;
  const connection = createConnection({ origin: "http://localhost", discover: async () => withRoot, connect: async () => client as never });
  try {
    await flush();
    expect(calls).toEqual([{ method: "project_init", params: { directory: "/synthetic/pages", name: "achilles pages" } }]);
    // a chat created now would start before the project exists and stay outside it
    expect(connection.state.phase).toBe("connecting");
    release();
    await flush();
    expect(connection.state).toEqual({ phase: "connected", authority: "controller" });
  } finally { connection.stop(); }
});

test("keeps discovery bearers in websocket subprotocols across rejection and retry", async () => {
  const controller = "fixture-controller-bearer";
  const observer = "fixture-observer-bearer";
  const shell = "fixture-shell-token";
  const failure = `${controller} ${observer} ${shell}`;
  const httpUrls: string[] = [];
  const upgrades: Array<{ url: string; protocols: string[] }> = [];
  const states: ConnectionState[] = [];
  const logs = (["log", "info", "warn", "error"] as const).map((level) => spyOn(console, level).mockImplementation(() => {}));
  const realFetch = globalThis.fetch;
  const realSocket = globalThis.WebSocket;
  globalThis.fetch = (async (url: string) => {
    httpUrls.push(url);
    if (httpUrls.length === 1) throw new Error(failure);
    return Response.json({ ...discovery, url: `${discovery.url}/?TOKEN=${controller}&token=${observer}&keep=yes`, controller_token: controller, observer_token: observer });
  }) as typeof fetch;
  globalThis.WebSocket = class extends EventTarget {
    constructor(url: string, protocols: string[]) {
      super();
      upgrades.push({ url, protocols });
      if (protocols.includes(`zeta.bearer.${observer}`)) throw new Error(failure);
      queueMicrotask(() => this.dispatchEvent(new Event("open")));
    }
    send(text: string) {
      const { id } = JSON.parse(text);
      if (upgrades.length === 1) return; // first hello times out
      const data = JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32001, message: failure } });
      queueMicrotask(() => this.dispatchEvent(new MessageEvent("message", { data })));
    }
    close() { this.dispatchEvent(new CloseEvent("close")); }
  } as unknown as typeof WebSocket;
  let timeout: (() => void) | undefined;
  const connection = createConnection({
    origin: "http://localhost",
    helloTimeoutMs: 25,
    setTimer(callback, ms) { if (ms === 25) timeout = callback; return callback; },
    clearTimer() {},
  });
  const unsubscribe = connection.subscribe(() => states.push(connection.state));
  try {
    await flush();
    expect(connection.state.phase).toBe("not_running");
    connection.retryNow();
    await flush();
    expect(timeout).toBeDefined();
    timeout!();
    await flush();
    expect(connection.state.phase).toBe("unresponsive");
    connection.retryNow();
    await flush();
    expect(connection.state).toMatchObject({ phase: "auth_failed", reason: "rejected" });
    expect(httpUrls).toEqual(Array(3).fill("/api/zeta/discovery")); // no page credential fetch
    expect(upgrades).toEqual([controller, controller, observer].map((token) => ({
      url: `${discovery.url}/?keep=yes`, protocols: ["zeta.v1", `zeta.bearer.${token}`],
    })));
    const exposed = JSON.stringify([states, connection.startCommand, logs.map((log) => log.mock.calls)]);
    for (const token of [controller, observer, shell]) expect(exposed).not.toContain(token);
  } finally {
    unsubscribe();
    connection.stop();
    globalThis.fetch = realFetch;
    globalThis.WebSocket = realSocket;
    logs.forEach((log) => log.mockRestore());
  }
});

test("hosted controller refusal never opens an observer or reads discovery", async () => {
  let opens = 0;
  let discoveries = 0;
  const roles: string[] = [];
  const connection = createConnection({
    origin: "http://localhost", discover: async () => { discoveries++; return discovery; },
    hosted: { fixedSessionId: "a".repeat(32), async open() {
      opens++;
      let receive = (_text: string) => {};
      return {
        onMessage(callback) { receive = callback; }, close() {},
        send(raw) {
          const { id, params } = JSON.parse(raw);
          roles.push(params.role ?? "controller");
          expect(params.features).toContain("shared_session_interaction");
          queueMicrotask(() => receive(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32001, message: "full" } })));
        },
      };
    } },
  });
  try {
    await flush();
    expect(connection.state.phase).toBe("controller_taken");
    expect(roles).toEqual(["controller"]);
    expect(opens).toBe(1);
    expect(discoveries).toBe(0);
  } finally { connection.stop(); }
});

const approvalFields = { enforce_approvals: false, default_approval_mode: "allow", persistent_approval_grants_allowed: true };
test.each([
  ["valid", approvalFields, { enforceApprovals: false, defaultMode: "allow", persistentGrantsAllowed: true }],
  ["enforced", { enforce_approvals: true, default_approval_mode: "ask", persistent_approval_grants_allowed: false }, { enforceApprovals: true, defaultMode: "ask", persistentGrantsAllowed: false }],
  ["absent", {}, null],
  ["invalid mode", { ...approvalFields, default_approval_mode: ["allow"] }, null],
  ["invalid enforcement", { ...approvalFields, enforce_approvals: "false" }, null],
  ["invalid grants", { ...approvalFields, persistent_approval_grants_allowed: 1 }, null],
  ["contradictory enforcement", { ...approvalFields, enforce_approvals: true }, null],
] as const)("retains only validated approval policy from hello: %s", async (_name, fields, expected) => {
  const connection = createConnection({ origin: "http://localhost", hosted: { fixedSessionId: "a".repeat(32), async open() {
    let receive = (_text: string) => {};
    return {
      onMessage(callback) { receive = callback; }, close() {},
      send(raw) {
        const { id, method } = JSON.parse(raw);
        expect(method).toBe("hello");
        queueMicrotask(() => receive(JSON.stringify({ jsonrpc: "2.0", id, result: {
          protocol_version: "1.2", capabilities: { requests: ["session_settings"] }, ...fields,
        } })));
      },
    };
  } } });
  try {
    await flush();
    expect(connection.state.phase).toBe("connected");
    expect(approvalHello(connection.client)).toEqual(expected);
  } finally { connection.stop(); }
});
