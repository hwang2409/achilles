import { afterEach, expect, test } from "bun:test";
import type { Connection } from "../zeta/connection";
import { bind, followBuilds, lease } from "./buildOwner";

const realFetch = globalThis.fetch;
afterEach(() => { sessionStorage.clear(); globalThis.fetch = realFetch; });

test("a build left running in another tab gives create mode back once zeta shows it idle, never while it runs", async () => {
  const writes: boolean[] = [];
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    writes.push(JSON.parse(String(init?.body)).enabled);
    return Response.json({});
  }) as typeof fetch;
  await lease("home", null, false);
  bind("s-away");
  let state = "running";
  const client = { request: async () => ({ session: { session_id: "other" }, state: "idle", pending_approvals: [], parked_sessions: [{ session_id: "s-away", state, pending_approvals: 0 }] }) };
  const connection = { get client() { return client; }, subscribe: () => () => {} } as unknown as Connection;
  const chat = { getSnapshot: () => ({ phase: "ready", sessionId: "other" }), subscribe: () => () => {} } as never;
  const stop = followBuilds(connection, chat, "home");
  try {
    await new Promise((resolve) => setTimeout(resolve, 2300));
    expect(writes).toEqual([true]);
    state = "idle";
    await new Promise((resolve) => setTimeout(resolve, 2300));
    expect(writes).toEqual([true, false]);
  } finally { stop(); }
});
