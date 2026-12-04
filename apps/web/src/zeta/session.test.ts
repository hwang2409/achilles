import { describe, expect, test } from "bun:test";
import { applyApprovalMode, applyParticipantApprovalMode, ChatBusyError, controlledRetry, loadSession, openHomeSession, ParkedLimitError, parkedLimit, SessionControlledError, SessionNotFoundError, TOO_MANY_CHATS, TooManyChatsError } from "./session";

describe("applyApprovalMode", () => {
  test("defers a mode change while the session is running", async () => {
    const methods: string[] = [];
    const client = { features: [], request: async (method: string) => {
      methods.push(method);
      if (method === "session_settings") return { model: "offline", approval_mode: "ask" };
      if (method === "status") return { state: "running" };
      throw new Error(`unexpected ${method}`);
    } };

    expect(await applyApprovalMode(client as never, "s", "allow")).toEqual({ approvalMode: "ask", model: "offline", pending: true });
    expect(methods).toEqual(["session_settings", "status"]);
  });

  test("does not inspect or write a mode that already matches", async () => {
    const methods: string[] = [];
    const client = { features: [], request: async (method: string) => {
      methods.push(method);
      return { model: "offline", approval_mode: "allow" };
    } };

    expect(await applyApprovalMode(client as never, "s", "allow")).toEqual({ approvalMode: "allow", model: "offline", pending: false });
    expect(methods).toEqual(["session_settings"]);
  });
});

describe("participant approval mode", () => {
  const id = "a".repeat(32);
  const ask = { model: "offline", approval_mode: "ask" };
  const confirmedAsk = { model: "offline", approvalMode: "ask", pending: false } as const;
  function fake(write: () => unknown, state = "idle") {
    const calls: Array<[string, object]> = [];
    const client = { request: async (method: string, params: object) => {
      calls.push([method, params]);
      if (method === "session_settings") return ask;
      if (method === "status") return { state };
      if (method === "set_settings") return write();
      throw new Error(`unexpected ${method}`);
    } } as never;
    return { client, calls };
  }

  test("only the request shape differs from the owner command; the result is Zeta's", async () => {
    for (const [apply, extra] of [[applyParticipantApprovalMode, {}], [applyApprovalMode, { model: "offline" }]] as const) {
      const { client, calls } = fake(() => ask);
      expect(await apply(client, id, "allow")).toEqual(confirmedAsk);
      expect(calls).toEqual([
        ["session_settings", { session_id: id }], ["status", { session_id: id }],
        ["set_settings", { session_id: id, approval_mode: "allow", ...extra }],
      ]);
    }
  });

  test("participant no-op, non-idle and lost authority never write", async () => {
    const unexpected = () => { throw new Error("unexpected write"); };
    const idle = fake(unexpected);
    expect(await applyParticipantApprovalMode(idle.client, id, "ask")).toEqual(confirmedAsk);
    expect(idle.calls.map(([method]) => method)).toEqual(["session_settings"]);
    const busy = fake(unexpected, "running");
    expect(await applyParticipantApprovalMode(busy.client, id, "allow")).toEqual({ ...confirmedAsk, pending: true });
    expect(busy.calls.map(([method]) => method)).toEqual(["session_settings", "status"]);
    const lost = fake(unexpected);
    await expect(applyParticipantApprovalMode(lost.client, id, "allow", () => false)).rejects.toHaveProperty("name", "AbortError");
    expect(lost.calls.map(([method]) => method)).toEqual(["session_settings", "status"]);
  });

  test("participant busy race rereads, while malformed and refused writes cannot confirm a mode", async () => {
    const racing = fake(() => { throw { code: -32004 }; });
    expect(await applyParticipantApprovalMode(racing.client, id, "allow")).toEqual({ ...confirmedAsk, pending: true });
    expect(racing.calls.map(([method]) => method)).toEqual(["session_settings", "status", "set_settings", "session_settings"]);
    const malformed = fake(() => ({ model: false, approval_mode: "deny" }));
    expect(await applyParticipantApprovalMode(malformed.client, id, "allow")).toEqual({ model: null, approvalMode: null, pending: false });
    const error = Object.assign(new Error("approval_mode is fixed by enforce_approvals"), { code: -32602, data: { code: "approval_mode_enforced" } });
    const refused = fake(() => { throw error; });
    await expect(applyParticipantApprovalMode(refused.client, id, "allow")).rejects.toBe(error);
    expect(refused.calls.map(([method]) => method)).toEqual(["session_settings", "status", "set_settings"]);
  });
});

describe("openHomeSession", () => {
  test("reports a missing resumed chat without creating a replacement", async () => {
    const methods: string[] = [];
    const client = { features: [], request: async (method: string) => {
      methods.push(method);
      if (method === "status") return { state: "idle" };
      throw { data: { code: "session_not_found" } };
    } };

    await expect(openHomeSession(client as never, "missing", "credential", "/tmp")).rejects.toBeInstanceOf(SessionNotFoundError);
    expect(methods).toEqual(["status", "resume"]);
  });

  test.each(["allow", "ask"] as const)("resumes confirmed %s without a settings write", async (mode) => {
    const methods: string[] = [];
    const client = { features: [], request: async (method: string) => {
      methods.push(method);
      if (method === "status") return { state: "idle" };
      if (method === "resume") return { session: { name: "existing" } };
      if (method === "session_settings") return { model: "offline", approval_mode: mode };
      throw new Error(`unexpected ${method}`);
    } };

    const result = await openHomeSession(client as never, "existing", "credential", "/tmp");
    expect(result.approvalMode).toBe(mode);
    expect(result.model).toBe("offline");
    expect(methods).toEqual(["status", "resume", "session_settings"]);
  });

  test("resumes once more when the other turn ended between resume and status", async () => {
    const methods: string[] = []; let resumes = 0;
    const client = { features: [], request: async (method: string) => {
      methods.push(method);
      if (method === "status") return methods.length === 1 ? { session: { session_id: "other" }, state: "running" } : { state: "idle" };
      if (method === "resume" && ++resumes === 1) throw Object.assign(new Error("a turn is already running"), { code: -32004 });
      if (method === "resume") return { session: { name: "existing", cwd: "/stored/dir" } };
      if (method === "session_settings") return { model: "offline", approval_mode: "allow" };
      throw new Error(`unexpected ${method}`);
    } };

    const result = await openHomeSession(client as never, "existing", "credential", "/tmp").catch((caught: Error) => ({ error: caught.message }));
    // the stored session cwd wins over the requested one: a resumed session keeps its own directory
    expect(result).toMatchObject({ id: "existing", name: "existing", cwd: "/stored/dir", rebind: false });
    expect(methods).toEqual(["status", "resume", "status", "resume", "session_settings"]);
  });

  // -32004 has two meanings in multi-controller mode: this tab's own turn runs, or zeta holds all the chats it allows
  test.each([
    ["resident_limit -> too many chats, not busy", { reason: "resident_limit" }, TooManyChatsError, TOO_MANY_CHATS, ["resume"]],
    ["parked_limit -> this tab keeps too many chats running, not busy", { reason: "parked_limit", parked: ["a", "b", "c"] }, ParkedLimitError, "this tab already keeps the most chats running that zeta allows", ["resume"]],
    ["no reason, this tab's turn runs -> busy", undefined, ChatBusyError, "this tab's chat is still running, so zeta could not open another chat here", ["resume", "status"]],
    ["another reason -> busy", { reason: "future_reason" }, ChatBusyError, "this tab's chat is still running, so zeta could not open another chat here", ["resume", "status"]],
  ] as const)("a -32004 resume refusal: %s", async (_name, data, kind, message, sent) => {
    const methods: string[] = [];
    const client = { features: ["resume_attach"], request: async (method: string) => {
      methods.push(method);
      if (method === "resume") throw Object.assign(new Error("refused"), { code: -32004, ...(data ? { data } : {}) });
      if (method === "status") return { session: { session_id: "running" }, state: "running" };
      throw new Error(`unexpected ${method}`);
    } };
    const caught = await openHomeSession(client as never, "existing", "credential", "/tmp").catch((error: unknown) => error);
    expect(caught).toBeInstanceOf(kind);
    expect((caught as Error).message).toBe(message);
    expect(methods).toEqual([...sent]);
  });

  // data.parked is outside input: keep only string ids, and a missing or malformed list is empty, not a crash
  test.each([
    ["the listed ids", ["a", "b", "c"], ["a", "b", "c"]],
    ["non-string entries dropped", ["a", 7, null, { id: "b" }, "c"], ["a", "c"]],
    ["not a list", "a,b,c", []],
    ["missing", undefined, []],
  ] as const)("a parked_limit refusal's chats: %s", async (_name, parked, expected) => {
    const client = { features: ["resume_attach"], request: async (method: string) => {
      if (method === "resume") throw Object.assign(new Error("refused"), { code: -32004, data: { reason: "parked_limit", ...(parked === undefined ? {} : { parked }) } });
      throw new Error(`unexpected ${method}`);
    } };
    const caught = await openHomeSession(client as never, "existing", "credential", "/tmp").catch((error: unknown) => error);
    expect(caught).toBeInstanceOf(ParkedLimitError);
    expect((caught as ParkedLimitError).parked).toEqual([...expected]);
  });

  test("parkedLimit ignores other refusals", () => {
    expect(parkedLimit({ code: -32004, data: { reason: "resident_limit" } })).toBeNull();
    expect(parkedLimit({ code: -32014, data: { reason: "parked_limit" } })).toBeNull();
    expect(parkedLimit(null)).toBeNull();
  });

  test.each([
    ["held for good -> controlled elsewhere after 3 retries", 99, "existing", 3, SessionControlledError, 4],
    ["freed during the retries (reload race) -> resumes", 2, "existing", 3, null, 3],
    ["a refusal that does not name this chat -> controlled elsewhere, no retry", 99, "other", 3, SessionControlledError, 1],
    ["no retries asked (a default attach) -> controlled elsewhere at once", 99, "existing", 0, SessionControlledError, 1],
  ] as const)("a -32014 session_controlled resume refusal: %s", async (_name, refusals, refusedId, retries, kind, resumes) => {
    const methods: string[] = []; const waits: number[] = [];
    const realWait = controlledRetry.wait;
    controlledRetry.wait = async (ms) => { waits.push(ms); };
    const client = { features: ["resume_attach"], request: async (method: string) => {
      methods.push(method);
      if (method === "resume" && methods.filter((sent) => sent === "resume").length <= refusals) throw Object.assign(new Error("session is controlled by another client"), { code: -32014, data: { code: "session_controlled", session_id: refusedId } });
      if (method === "resume") return { session: { name: "existing" } };
      if (method === "session_settings") return { model: "offline", approval_mode: "allow" };
      throw new Error(`unexpected ${method}`);
    } };
    const result = await openHomeSession(client as never, "existing", "credential", "/tmp", () => true, retries).catch((error: unknown) => error).finally(() => { controlledRetry.wait = realWait; });
    if (kind === null) expect(result).toMatchObject({ id: "existing", name: "existing" });
    else expect(result).toBeInstanceOf(kind);
    if (kind) expect((result as SessionControlledError).sessionId).toBe("existing");
    expect(methods.filter((sent) => sent === "resume")).toHaveLength(resumes);
    expect(waits.reduce((total, ms) => total + ms, 0)).toBe(refusedId === "other" ? 0 : (resumes - 1) * 500);
  });
});

describe("loadSession", () => {
  const replayClient = (request: (method: string, params: Record<string, unknown>) => unknown, revision: () => number = () => 0) => {
    const snapshots: unknown[][] = [];
    const controller = new AbortController();
    const client = {
      features: ["session_replay_seq"],
      request: async (method: string, params: Record<string, unknown>) => request(method, params),
      replay: async (_id: string, load: (signal: AbortSignal) => Promise<unknown[]>) => { snapshots.push(await load(controller.signal)); return { store: {}, release() {} }; },
      replayRevision: revision,
    };
    return { client: client as never, snapshots, abort: () => controller.abort() };
  };
  const joined = (state: string, messages: unknown[] = [], next_before: number | null = null, repair_generation: string | null = null) => ({ messages, next_before, history_validator: { end: 1, entry_id: "e", repair_generation }, status: { state, pending_approvals: [] }, replay: { stream_id: "r", history_seq: 0 } });
  const stopped = (reason: string) => ({ session: { session_id: "s" }, state: "idle", last_turn_outcome: { turn_id: "t", reason } });

  test("reads older rows, then installs the join that finds them read, so no event of that join is dropped", async () => {
    const text = (id: string) => ({ id, role: "assistant", content: [{ type: "text", text: id }] });
    const requests: string[] = [];
    const { client, snapshots } = replayClient((method, params) => {
      requests.push(`${method}:${params.before ?? ""}`);
      if (method === "session_history_and_subscribe") return joined("running", [text(requests.length === 1 ? "new" : "newer")], 3);
      if (method === "session_history") return params.before === 3 ? { messages: [text("mid")], next_before: 1 } : { messages: [text("old")], next_before: null };
      throw new Error(`unexpected ${method}`);
    });
    await loadSession(client, "s");
    expect(requests).toEqual(["session_history_and_subscribe:", "session_history:3", "session_history:1", "session_history_and_subscribe:"]);
    const shown = JSON.stringify(snapshots.at(-1));
    const at = ["old", "mid", "newer"].map((id) => shown.indexOf(`"${id}"`));
    expect(at[0]).toBeGreaterThan(-1);
    expect(at[0] < at[1] && at[1] < at[2]).toBe(true);
    expect(shown).not.toContain('"new"');
  });

  const said = (id: string, text: string, delivery_id: string) => ({ id, role: "user", content: [{ type: "text", text }], tool_result: null, delivery_id });
  const drop = (text: string, reason: string) => ({ id: `d-${reason}`, role: "system", event: "delivery_status", delivery_id: "steer-1", method: "steer", status: "dropped", content: [{ type: "text", text }], reason });
  test.each([
    // a steer zeta read only after the turn ended: dropped as "disconnect" with the browser still there, then resent
    ["unread steer dropped as disconnect, then resent", [said("u1", "first", "a"), drop("steer", "disconnect"), said("u2", "steer", "b")], [["first", undefined], ["steer", undefined]]],
    ["unread steer dropped at turn_end, then resent", [said("u1", "first", "a"), drop("steer", "turn_end"), said("u2", "steer", "b")], [["first", undefined], ["steer", undefined]]],
    ["a disconnect drop followed by a different message stays not delivered", [said("u1", "first", "a"), drop("steer", "disconnect"), said("u2", "other", "b")], [["first", undefined], ["steer", "dropped"], ["other", undefined]]],
    ["a lost connection with no resend stays not delivered", [said("u1", "first", "a"), drop("steer", "disconnect")], [["first", undefined], ["steer", "dropped"]]],
    ["an abort drop followed by the same text folds on replay", [said("u1", "first", "a"), drop("steer", "abort"), said("u2", "steer", "b")], [["first", undefined], ["steer", undefined]]],
  ])("history delivery: %s", async (_name, rows, expected) => {
    const { client, snapshots } = replayClient((method) => method === "status" ? stopped("completed") : joined("idle", rows));
    await loadSession(client, "s");
    const users = (snapshots.at(-1) as Array<{ type: string; text?: string; delivery_status?: string }>).filter((event) => event.type === "user_message");
    expect(users.map((event) => [event.text, event.delivery_status])).toEqual(expected);
  });

  test("loads a wake-started chat without treating its turn metadata as a transcript row", async () => {
    const wake = { id: "wake", role: "system", event: "turn_start", data: { turn: 1, turn_id: "wake", cause: [{ kind: "pending_prompt", prompt_id: "prompt" }] } };
    const reply = { id: "reply", role: "assistant", content: [{ type: "text", text: "wake reply" }] };
    const { client, snapshots } = replayClient((method) => method === "status" ? stopped("completed") : joined("idle", [wake, reply]));
    await loadSession(client, "s");
    expect(snapshots[0]).not.toContainEqual(expect.objectContaining({ type: "error" }));
    expect(snapshots[0]).toContainEqual({ type: "turn_recorded", data: wake.data });
    expect(JSON.stringify(snapshots[0])).toContain("wake reply");
    expect(snapshots[0]?.at(-1)).toEqual({ type: "run_end" });
  });

  test("joins again after a stale join", async () => {
    let joins = 0;
    const { client } = replayClient((method) => {
      joins += 1;
      if (joins === 1) throw Object.assign(new Error("stale"), { code: -32009 });
      return method === "session_history_and_subscribe" ? joined("running") : null;
    });
    await loadSession(client, "s");
    expect(joins).toBe(2);
  });

  test("ends the snapshot with the kept turn or with how zeta stopped the last one", async () => {
    const tail = async (status: { state: string }) => {
      const { client, snapshots } = replayClient((method) => method === "status" ? status : joined(status.state));
      await loadSession(client, "s");
      return snapshots.at(-1);
    };
    const ended = (reason: string, session = "s") => ({ session: { session_id: session }, state: "idle", last_turn_outcome: { turn_id: "t", reason } });
    expect(await tail({ session: { session_id: "s" }, state: "running" } as never)).toEqual([{ type: "run_start" }, { type: "turn_start" }]);
    expect(await tail(ended("disconnect"))).toEqual([{ type: "run_end", outcome: "disconnected" }]);
    expect(await tail(ended("user_stop"))).toEqual([{ type: "run_end", outcome: "cancelled" }]);
    expect(await tail(ended("completed"))).toEqual([{ type: "run_end" }]);
    expect(await tail(ended("disconnect", "other"))).toEqual([{ type: "run_end" }]);
  });

  test("installs the join whose status read saw no event, with its outcome", async () => {
    // a background child sends an event during the first status read: that join's events were dropped
    let revision = 0; let joins = 0; let reads = 0;
    const { client, snapshots } = replayClient((method) => {
      if (method === "session_history_and_subscribe") { joins += 1; return joined("idle", [{ id: `join-${joins}`, role: "assistant", content: [{ type: "text", text: `join-${joins}` }] }]); }
      if (method === "status") { reads += 1; if (reads === 1) revision += 1; return stopped("user_stop"); }
      throw new Error(`unexpected ${method}`);
    }, () => revision);
    await loadSession(client, "s");
    expect(joins).toBe(2);
    const shown = JSON.stringify(snapshots.at(-1));
    expect(shown).toContain("join-2");
    expect(shown).not.toContain("join-1");
    expect(snapshots.at(-1)?.at(-1)).toEqual({ type: "run_end", outcome: "cancelled" });
  });

  test("an event during every status read stops after 3 reads and installs with no outcome", async () => {
    let revision = 0; let joins = 0; let reads = 0;
    const { client, snapshots } = replayClient((method) => {
      if (method === "session_history_and_subscribe") { joins += 1; return joined("idle"); }
      if (method === "status") { if (++reads > 10) throw new Error("status reads have no limit"); revision += 1; return stopped("user_stop"); }
      throw new Error(`unexpected ${method}`);
    }, () => revision);
    await loadSession(client, "s");
    expect({ joins, reads }).toEqual({ joins: 4, reads: 3 });
    expect(snapshots.at(-1)).toEqual([{ type: "run_end" }]);
  });

  test("a chat that keeps going stale fails with a clear error after 5 restarts", async () => {
    let joins = 0;
    const { client } = replayClient(() => { if (++joins > 10) throw new Error("stale joins have no limit"); throw Object.assign(new Error("stale"), { code: -32009 }); });
    await expect(loadSession(client, "s")).rejects.toThrow("this chat kept changing while it loaded");
    expect(joins).toBe(6);
  });

  test("a cursor that changes on every join fails with a clear error after 5 older reads", async () => {
    let joins = 0; let older = 0;
    const { client } = replayClient((method) => {
      if (method === "session_history_and_subscribe") return joined("running", [], ++joins);
      if (++older > 10) throw new Error("older reads have no limit");
      return { messages: [], next_before: null };
    });
    await expect(loadSession(client, "s")).rejects.toThrow("this chat kept changing while it loaded");
    expect({ joins, older }).toEqual({ joins: 6, older: 5 });
  });

  test("reads older rows again when a repair lands between the two joins", async () => {
    const requests: string[] = [];
    const { client, snapshots } = replayClient((method) => {
      requests.push(method);
      const joins = requests.filter((name) => name === "session_history_and_subscribe").length;
      if (method === "session_history_and_subscribe") return joined("running", [], 3, joins === 1 ? null : "repair-1");
      return { messages: [{ id: `older-${joins}`, role: "assistant", content: [{ type: "text", text: `older-${joins}` }] }], next_before: null };
    });
    await loadSession(client, "s");
    expect(requests).toEqual(["session_history_and_subscribe", "session_history", "session_history_and_subscribe", "session_history", "session_history_and_subscribe"]);
    const shown = JSON.stringify(snapshots.at(-1));
    expect(shown).toContain("older-2");
    expect(shown).not.toContain("older-1");
  });

  test("stops at the next request once fulcrum aborts the load or the page moves on", async () => {
    const aborted = replayClient((method) => { if (method === "session_history_and_subscribe") { abortLoad(); return joined("running", [], 3); } throw new Error(`unexpected ${method}`); });
    const abortLoad = aborted.abort;
    await expect(loadSession(aborted.client, "s")).rejects.toMatchObject({ name: "AbortError" });

    let wanted = true; const methods: string[] = [];
    const moved = replayClient((method) => { methods.push(method); wanted = false; return joined("running", [], 3); });
    await expect(loadSession(moved.client, "s", () => wanted)).rejects.toMatchObject({ name: "AbortError" });
    expect(methods).toEqual(["session_history_and_subscribe"]);
  });

  test("a zeta without session_replay_seq gets a clear error", async () => {
    const client = { features: [], request: async () => { throw new Error("unexpected request"); } };
    await expect(loadSession(client as never, "s")).rejects.toThrow("this zeta is too old to open chats");
  });
});
