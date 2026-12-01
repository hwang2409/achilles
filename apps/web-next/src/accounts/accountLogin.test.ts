import { expect, test } from "bun:test";
import { ACCOUNT_LIST_IDLE_FEATURE } from "../zeta/accounts";
import type { Connection } from "../zeta/connection";
import { createAccountLogin } from "./accountLogin";

// the review's bound; these tests never reach it
const live = new AbortController().signal;

const sentinel = "https://signin.invalid/browser-only-fixture";
const pending = { state: "pending", authorization_url: sentinel };
const empty = { revision: "a".repeat(64), data: { accounts: [] } };

function setup(start: unknown, status: unknown = { state: "succeeded" }, cancel: unknown = { state: "cancelled" }, blocked = false, catalog: unknown = empty) {
  const calls: Array<[string, object]> = [];
  const locations: string[] = [];
  const popup = { opener: {} as unknown, closed: false, close() { popup.closed = true; }, location: { replace: (url: string) => {
    expect(popup.opener).toBeNull();
    locations.push(url);
  } } };
  const listeners = new Set<() => void>();
  let authority: "observer" | "controller" = "observer";
  let connected = true;
  const client = { features: [ACCOUNT_LIST_IDLE_FEATURE], onClose: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; },
    async request(method: string, params: object) {
      expect(authority).toBe("controller");
      calls.push([method, params]);
      const result = method === "login_start" ? start : method === "login_status" ? status : method === "login_cancel" ? cancel : catalog;
      if (result instanceof Error) throw result;
      return result;
    },
  } as unknown as Connection["client"];
  const login = createAccountLogin({
    get client() { return connected ? client : null; },
    get state() { return connected ? { phase: "connected" as const, authority } : { phase: "connecting" as const, attempt: 0, lost: false }; },
    async takeControl() { calls.push(["take", {}]); authority = "controller"; return null; },
  }, () => { calls.push(["open", {}]); return blocked ? null : popup; }, 25);
  const drop = () => { connected = false; listeners.forEach(fn => fn()); };
  return { login, calls, locations, popup, drop };
}

type Harness = ReturnType<typeof setup>;
async function deadline<T>(h: Harness, name: string, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out: ${name}`)), 1000);
    })]);
  } catch (error) { h.login.stop(); throw error; }
  finally { clearTimeout(timer); }
}
async function receipt(h: Harness) {
  const { login } = h;
  const initial = login.snapshot();
  if (initial && "at" in initial) return initial;
  let unsubscribe = () => {};
  try {
    return await deadline(h, "login terminal receipt", new Promise<NonNullable<ReturnType<typeof login.snapshot>>>(resolve => {
      unsubscribe = login.subscribe(() => {
        const next = login.snapshot();
        if (next && "at" in next) resolve(next);
      });
    }));
  } finally { unsubscribe(); }
}

const contention = Object.assign(new Error(sentinel), { code: -32005, data: { code: "login_in_progress" } });
test.each([
  ["succeeded immediately", { state: "succeeded" }, undefined, "succeeded", []],
  ["succeeded by polling", pending, undefined, "succeeded", ["login_status"]],
  ["idle by polling", pending, { state: "idle" }, "idle", ["login_status"]],
  ["login-in-progress", contention, undefined, "contention", []],
] as const)("%s rereads the catalog and keeps control", async (_name, start, status, expected, extra) => {
  const h = setup(start, status);
  try {
    const task = h.login.start({ provider: "claude" }, live);
    expect(h.calls.map(([method]) => method)).toEqual(["open", "take"]);
    await deadline(h, "login_start", task);
    if (extra.length) {
      expect(h.login.snapshot()?.state).toBe("pending");
    }
    expect((await receipt(h)).state).toBe(expected);
    expect(h.calls).toEqual([["open", {}], ["take", {}], ["login_start", { provider: "claude" }],
      ...extra.map((method): [string, object] => [method, { provider: "claude" }]), ["account_list", {}]]);
    expect(h.popup.closed).toBe(!extra.length);
  } finally { h.login.stop(); }
});

test.each(["login_timeout", "login_lock_timeout", "login_save_failed", "login_port_in_use", "login_callback_error", "login_failed", sentinel])("safe failure: %s", async code => {
  const h = setup({ state: "failed", error: { code, message: sentinel } });
  try {
    await deadline(h, "failed login_start", h.login.start({ provider: "codex" }, live));
    const result = h.login.snapshot();
    expect(result?.state).toBe("failed");
    expect(JSON.stringify(result)).not.toContain(sentinel);
    if (code !== sentinel) expect(result?.state === "failed" && result.detail).toContain(code);
    expect(h.calls.at(-1)?.[0]).toBe("account_list");
  } finally { h.login.stop(); }
});

test.each(["cancelled", "succeeded"])("cancel before commit or after commit: %s", async state => {
  const h = setup(pending, undefined, { state });
  try {
    await deadline(h, "named login_start", h.login.start({ provider: "codex", account: "codex:sample" }, live));
    expect(h.calls[2]).toEqual(["login_start", { provider: "codex", account: "codex:sample" }]);
    await deadline(h, "login_cancel", h.login.cancel());
    expect(h.login.snapshot()?.state).toBe(state);
    expect(h.calls.slice(3)).toEqual([["login_cancel", { provider: "codex" }], ["account_list", {}]]);
  } finally { h.login.stop(); }
});

test("drop after start does not resend; duplicate cannot open or take", async () => {
  const h = setup(pending);
  try {
    const task = h.login.start({ provider: "claude" }, live);
    await deadline(h, "duplicate start refusal", h.login.start({ provider: "codex" }, live));
    await deadline(h, "original login_start", task);
    h.drop();
    expect((await receipt(h)).state).toBe("unknown");
    expect(h.locations).toEqual([sentinel]);
    expect(h.calls.map(([method]) => method)).toEqual(["open", "take", "login_start"]);
  } finally { h.login.stop(); }
});

test.each(["javascript:alert(1)", "http://signin.invalid/", "https://fixture@signin.invalid/"])("unsafe popup URL is not used: %s", async authorization_url => {
  const h = setup({ ...pending, authorization_url });
  try {
    await deadline(h, "cancel after rejecting URL", h.login.start({ provider: "claude" }, live));
    expect(h.login.snapshot()?.state).toBe("blocked");
    expect(h.locations).toEqual([]);
    expect(h.calls.map(([method]) => method)).toEqual(["open", "take", "login_start", "login_cancel", "account_list"]);
  } finally { h.login.stop(); }
});

test("popup blocked before taking control sends nothing", async () => {
  const h = setup(pending, undefined, undefined, true);
  try {
    await deadline(h, "blocked popup", h.login.start({ provider: "claude" }, live));
    expect(h.login.snapshot()?.state).toBe("blocked");
    expect(h.calls).toEqual([["open", {}]]);
  } finally { h.login.stop(); }
});

// U2c minor 1: the review's wait covers only opening sign-in; the user's own sign-in in the provider's tab is this status's
// wait. no result in it is unknown, read from the catalog; nothing is cancelled for the user
test("a sign-in still pending at the 5 minute bound becomes unknown, rereads the catalog, and sends no cancel", async () => {
  const realTimeout = globalThis.setTimeout;
  const bounds: Array<[() => void, number]> = [];
  // only the 5 minute bound is held; the 25 ms polls run for real
  globalThis.setTimeout = ((run: () => void, ms?: number, ...rest: unknown[]) => ms !== undefined && ms >= 60_000 ? (bounds.push([run, ms]), 0)
    : realTimeout(run, ms, ...rest)) as typeof setTimeout;
  const h = setup(pending, { state: "pending" });
  try {
    await deadline(h, "login_start", h.login.start({ provider: "claude" }, live));
    expect(h.login.snapshot()?.state).toBe("pending");
    expect(bounds.map(([, ms]) => ms)).toEqual([300_000]);
    bounds[0]![0]();
    expect((await receipt(h)).state).toBe("unknown");
    expect(h.calls.map(([method]) => method).filter((method) => method !== "login_status")).toEqual(["open", "take", "login_start", "account_list"]);
  } finally { h.login.stop(); globalThis.setTimeout = realTimeout; }
});

// U7d review minor 4: a refused start waited for the catalog reread (its own 20 s limit) before it ended, so near the
// review's bound the review said unknown for a start zeta refused. it ends at the refusal; the list follows when the read lands
test("a refused start ends at the refusal and rereads the catalog after it", async () => {
  let answer = (_catalog: unknown) => {};
  const h = setup(Object.assign(new Error("refused"), { code: -32602 }), undefined, undefined, false, new Promise((done) => { answer = done; }));
  try {
    expect((await deadline(h, "login_start", h.login.start({ provider: "claude" }, live)))?.state, "the start's own result").toBe("failed");
    expect(h.calls.map(([method]) => method)).toEqual(["open", "take", "login_start", "account_list"]);
    expect(h.login.catalog(), "no catalog before the read answers").toBeNull();
    answer(empty);
    await deadline(h, "catalog", new Promise<void>((done) => { const stop = h.login.subscribe(() => { stop(); done(); }); }));
    expect(h.login.catalog()?.value.accounts, "the catalog after the read").toEqual([]);
  } finally { h.login.stop(); }
});
