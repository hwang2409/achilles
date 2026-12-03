import { fromZetaEvent, fromZetaHistory, statusTurnOutcome, type SessionLease, type ZetaClient } from "@fulcrum/zeta";
import type { RunEvent } from "@fulcrum/core";
import { supportsFeature, supportsRequest } from "./connection";
import { UNREAD_DROPS } from "./message";

type Status = { session?: { session_id: string } | null; state: "idle" | "running" | "tool"; pending_approvals?: Array<{ request_id: string; tool_call: unknown; delegated: boolean; resolution_pending?: string }>; last_turn_outcome?: { turn_id?: unknown; reason?: unknown } | null };

export const pageBinding = (credential: string, cwd: string) => ({ cwd, mcp_bindings: [{ server: "achilles", headers: { Authorization: `Bearer ${credential}` } }] });

export async function rebindPage(client: ZetaClient, sessionId: string, binding: ReturnType<typeof pageBinding>) {
  return client.request("resume", { session_id: sessionId, ...binding });
}

/** The session whose turn is still running, or null when zeta is idle. */
export async function runningSession(client: ZetaClient): Promise<string | null> {
  const status = await client.request("status", {}) as Status;
  return status.state === "idle" ? null : status.session?.session_id ?? null;
}

/** zeta refuses `resume` and `new_session` (-32004) while this tab's turn runs; sessionId names the running chat. */
export class ChatBusyError extends Error {
  constructor(readonly sessionId: string | null) { super(sessionId ? "this tab's chat is still running, so zeta could not open another chat here" : "zeta was busy a moment ago and is ready now"); }
}

/** zeta refuses `resume` and `new_session` (-32004, `data.reason: "resident_limit"`) while it holds all the open chats it allows. */
export const TOO_MANY_CHATS = "zeta has too many open chats. a closed tab keeps its chat open for about 90 s, and chats kept running in a tab count too, so wait a minute or close a chat tab, then try again.";
export class TooManyChatsError extends Error {
  constructor() { super(TOO_MANY_CHATS); }
}
export const isResidentLimit = (caught: unknown) => {
  const error = caught as { code?: unknown; data?: { reason?: unknown } | null } | null;
  return error?.code === -32004 && error.data?.reason === "resident_limit";
};

/** zeta refuses a swap that would park one more busy chat (-32004, `data.reason: "parked_limit"`): this tab already keeps
 * `parked` running (the parked and closing chats, in no set order). */
export class ParkedLimitError extends Error {
  constructor(readonly parked: string[]) { super("this tab already keeps the most chats running that zeta allows"); }
}
/** The ParkedLimitError for a parked_limit refusal, else null. `data.parked` is outside input: only string ids are kept. */
export const parkedLimit = (caught: unknown) => {
  const error = caught as { code?: unknown; data?: { reason?: unknown; parked?: unknown } | null } | null;
  if (error?.code !== -32004 || error.data?.reason !== "parked_limit") return null;
  const parked = error.data.parked;
  return new ParkedLimitError(Array.isArray(parked) ? parked.filter((id): id is string => typeof id === "string") : []);
};
/** A swap refusal as the error achilles shows: too many chats, too many parked chats, or `caught` unchanged. */
export const swapRefusal = (caught: unknown) => isResidentLimit(caught) ? new TooManyChatsError() : parkedLimit(caught) ?? caught;

type SessionSettings = { model: string; approval_mode?: string | null };
type ApprovalModeResult = { approvalMode?: string | null; model: string; pending: boolean };

export async function applyApprovalMode(client: ZetaClient, sessionId: string, mode: string, current = () => true): Promise<ApprovalModeResult> {
  let settings = await client.request("session_settings", { session_id: sessionId }) as SessionSettings;
  if (settings.approval_mode === mode) return { approvalMode: settings.approval_mode, model: settings.model, pending: false };
  const status = await client.request("status", { session_id: sessionId }) as Status;
  if (status.state !== "idle") return { approvalMode: settings.approval_mode, model: settings.model, pending: true };
  try {
    if (!current()) throw aborted();
    settings = await client.request("set_settings", { session_id: sessionId, model: settings.model, approval_mode: mode }) as SessionSettings;
    return { approvalMode: settings.approval_mode, model: settings.model, pending: false };
  } catch (caught) {
    if ((caught as { code?: unknown }).code !== -32004) throw caught;
    settings = await client.request("session_settings", { session_id: sessionId }) as SessionSettings;
    return { approvalMode: settings.approval_mode, model: settings.model, pending: true };
  }
}

export function creationApprovalMode(serverMode: string | null | undefined, autoApproveDefault = true): "ask" | "allow" {
  return serverMode === "ask" || !autoApproveDefault ? "ask" : "allow";
}

/** zeta cannot open this chat: deleted, or (`otherProject`) outside this serve's project and not held by it. */
export class SessionNotFoundError extends Error {
  constructor(readonly otherProject = false) { super(otherProject ? "this chat belongs to another project" : "this chat no longer exists"); }
}
export class SessionOwnedError extends Error {
  constructor() { super("session_owned"); }
}
/** zeta refuses `resume` (-32014, `data.code: "session_controlled"`) while another client, such as another tab, holds the chat. */
export class SessionControlledError extends Error {
  constructor(readonly sessionId: string) { super("this chat is open or kept running in another tab."); }
}
// a reload can reach zeta before zeta has seen the old page's socket close; the chat is free a moment later, so retry
// a refusal that names this chat
export const CONTROLLED_RETRIES = 3;
export const CONTROLLED_RETRY_MS = 500;
// the retry pause; tests replace `wait` so a held chat does not sleep for real
export const controlledRetry = { wait: (ms: number) => new Promise<void>((done) => setTimeout(done, ms)) };

export async function openHomeSession(client: ZetaClient, id: string, credential: string, cwd: string, serverMode?: string | null, current: () => boolean = () => true, retries = CONTROLLED_RETRIES) {
  let controlledRetries = 0;
  let name: string | null = null;
  let sessionCwd: string | null = null;
  // With `resume_attach`, `resume` of this chat during its live turn (for example an approval wait after a reload)
  // attaches and re-binds the page tools at once. Without it zeta refuses that `resume`, so attach without it: the
  // transcript and pending approval come from status and history, and `rebind` re-sends the page binding when idle.
  // With `turn_reconnect`, a running turn kept after a reload reattaches through this same `resume`.
  let rebind = !supportsFeature(client, "resume_attach") && await runningSession(client) === id;
  for (let retried = false; !rebind;) {
    try {
      const resumed = await rebindPage(client, id, pageBinding(credential, cwd)) as { session?: { name?: string | null; cwd?: unknown } };
      name = resumed.session?.name ?? null;
      // the stored session cwd; page.workspace is only what achilles asked for, and a resumed session keeps its own
      sessionCwd = typeof resumed.session?.cwd === "string" ? resumed.session.cwd : null;
      break;
    } catch (caught) {
      const { code: reason, session_id: refusedId } = (caught as { data?: { code?: string; session_id?: string } }).data ?? {};
      if (reason === "session_not_found" || reason === "session_out_of_scope") throw new SessionNotFoundError(reason === "session_out_of_scope");
      if (reason === "session_owned") throw new SessionOwnedError();
      const refusal = swapRefusal(caught);
      if (refusal !== caught) throw refusal;
      if (reason === "session_controlled") {
        if (refusedId !== id || ++controlledRetries > retries) throw new SessionControlledError(id);
        await controlledRetry.wait(CONTROLLED_RETRY_MS);
        if (!current()) throw aborted();
        continue;
      }
      if ((caught as { code?: unknown }).code !== -32004) throw caught;
      const running = await runningSession(client);
      rebind = running === id;
      // null: the other turn ended between `resume` and `status`, so zeta is idle now and one more `resume` works
      if (!rebind && (running !== null || retried)) throw new ChatBusyError(running);
      retried = true;
    }
  }
  if (!current()) throw aborted();
  if (serverMode === "ask") return { id, name, cwd: sessionCwd, rebind, ...await applyApprovalMode(client, id, "ask", current) };
  const settings = await client.request("session_settings", { session_id: id }) as SessionSettings;
  return { id, name, cwd: sessionCwd, rebind, approvalMode: settings.approval_mode, model: settings.model, pending: false };
}

const statusEvents = (id: string, status: Status): RunEvent[] => (status.pending_approvals ?? []).flatMap((item) => fromZetaEvent({ event: "approval_request", session_id: id, ...item, ...(item.resolution_pending ? { state: "resolving", status: "resolving…" } : {}) }));
// A kept running turn (a reload during it) needs `turn_start` too: the composer stop control and header read `turn`.
// An idle chat whose last turn zeta stopped (user stop, or no client back within the grace) says so in its outcome.
const terminal = (id: string, status: Status): RunEvent[] => {
  if (status.state !== "idle") return [{ type: "run_start" }, { type: "turn_start" }];
  const outcome = status.session?.session_id === id ? statusTurnOutcome(status.last_turn_outcome) : undefined;
  return [{ type: "run_end", ...(outcome === "cancelled" || outcome === "disconnected" ? { outcome } : {}) }];
};

type Row = { event?: unknown; role?: unknown; status?: unknown; reason?: unknown; tool_result?: unknown; content?: unknown } | null;
const rowText = (row: Row) => Array.isArray(row?.content) ? row.content.map((block: { type?: unknown; text?: unknown } | null) => block?.type === "text" && typeof block.text === "string" ? block.text : "").join("") : "";

/**
 * The composer resends a steer zeta dropped unread (UNREAD_DROPS) as a new message, and live that resend takes over
 * the steer's row. Zeta's history has no link between the drop and the resend, so a drop whose text the next user row
 * repeats was delivered by that row and is not shown. fulcrum folds only `turn_end` drops this way; zeta also drops an
 * unread steer as `disconnect` when it starts no next turn, with the browser still connected.
 * shortcut: within one load's rows, as fulcrum's own fold.
 */
function withoutResentDrops(rows: unknown[]): unknown[] {
  const resent = new Set<unknown>();
  let pending: { row: unknown; text: string }[] = [];
  for (const value of rows) {
    const row = value as Row;
    if (row?.event === "delivery_status" && row.status === "dropped" && UNREAD_DROPS.has(row.reason)) pending.push({ row, text: rowText(row) });
    else if (row?.event === undefined && row?.role === "user" && row.tool_result == null) {
      const text = rowText(row);
      const matched = pending.filter((drop) => drop.text === text);
      for (const drop of matched) resent.add(drop.row);
      pending = matched.length ? pending.filter((drop) => drop.text !== text) : [];
    }
  }
  return resent.size ? rows.filter((row) => !resent.has(row)) : rows;
}

type Joined = { messages?: unknown[]; next_before: number | null; history_validator: { repair_generation?: string | null }; status: Status };

// each older-rows read and each stale join (-32009) is one restart; a chat that keeps changing this often fails clearly
const RESTART_LIMIT = 5;
// an idle chat's busy background child can send an event during every status read; after this many, skip the outcome
const STATUS_READ_LIMIT = 3;
const aborted = () => Object.assign(new Error("request aborted"), { name: "AbortError" });

/**
 * Opens `id` on a fresh store from one `session_history_and_subscribe` join (`session_replay_seq`). zeta streams every
 * event after the join, including a reply published before its history row was written and, with `in_flight_replay`,
 * the reply text and tool output streamed before the join. fulcrum drops events while the store loads, so the snapshot
 * is installed in the same task as the join reply: rows older than the join's page are read first by an earlier join
 * (they never change while the cursor and repair generation stay), and the join that finds them already read is used.
 * `current` is false once the page no longer wants this chat (a chat switch or unmount): the load then stops.
 */
export async function loadSession(client: ZetaClient, id: string, current: () => boolean = () => true, interaction = false): Promise<SessionLease> {
  if (!supportsFeature(client, "session_replay_seq")) throw new Error("this zeta is too old to open chats. update zeta, then restart zeta serve.");
  if (interaction && (!supportsFeature(client, "multi_controller") || !supportsFeature(client, "shared_session_interaction") || !supportsRequest(client, "session_interaction_join"))) {
    throw new Error("this zeta cannot open the hosted chat for interaction.");
  }
  const load = async (signal?: AbortSignal): Promise<RunEvent[]> => {
    let older: { cursor: number; repair: string | null; rows: unknown[] } | null = null;
    const request = async (method: string, params: Record<string, unknown>) => {
      if (signal?.aborted || !current()) throw aborted();
      return client.request(method, params, { signal });
    };
    const readOlder = async (cursor: number, validator: unknown) => {
      const pages: unknown[][] = [];
      for (let before: number | null = cursor; before !== null;) {
        const page = await request("session_history", { session_id: id, before, history_validator: validator }) as Joined;
        pages.unshift(page.messages ?? []);
        before = page.next_before;
      }
      return pages.flat();
    };
    // the join's status has no last turn outcome; null when an event arrived during the read (it was dropped)
    const idleOutcome = async (revision: number) => {
      const status = await request("status", {}) as Status;
      return client.replayRevision(id) === revision ? status : null;
    };
    let restarts = 0;
    let statusReads = 0;
    const restart = () => { if (++restarts > RESTART_LIMIT) throw new Error("this chat kept changing while it loaded. reload the page to try again."); };
    // one join; null when it must join again because events of this join were dropped
    const attempt = async (): Promise<RunEvent[] | null> => {
      const joined = await request(interaction ? "session_interaction_join" : "session_history_and_subscribe", { session_id: id }) as Joined & { interaction?: { session_id?: unknown; role?: unknown } };
      if (interaction && (joined?.interaction?.session_id !== id || joined.interaction.role !== "participant")) {
        throw new Error("this zeta did not grant interaction for the hosted chat.");
      }
      const revision = client.replayRevision(id);
      const cursor = joined.next_before;
      const repair = cursor === null ? null : joined.history_validator.repair_generation ?? null;
      if (cursor !== null && (older?.cursor !== cursor || older.repair !== repair)) {
        restart();
        older = { cursor, repair, rows: await readOlder(cursor, joined.history_validator) };
        return null;
      }
      let status = joined.status;
      if (!interaction && status.state === "idle" && statusReads < STATUS_READ_LIMIT) {
        statusReads += 1;
        const read = await idleOutcome(revision);
        if (!read) return null;
        status = { ...status, session: read.session, last_turn_outcome: read.last_turn_outcome };
      }
      const rows = [...(cursor === null ? [] : older!.rows), ...(joined.messages ?? [])];
      // Historical turn_start is wake metadata, not a transcript row or a live turn signal.
      const transcript = rows.filter((row) => (row as Row)?.event !== "turn_start");
      return [...fromZetaHistory(withoutResentDrops(transcript)), ...statusEvents(id, status), ...terminal(id, status)];
    };
    for (;;) {
      try {
        const events = await attempt();
        if (events) return events;
      } catch (caught) {
        if ((caught as { code?: unknown }).code !== -32009) throw caught; // stale join or history cursor: start again
        older = null;
        restart();
      }
    }
  };
  return client.replay(id, load);
}
