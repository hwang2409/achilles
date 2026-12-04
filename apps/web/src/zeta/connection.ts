// adapted from gamma@6cd69671 src/connection.ts
import { createClient, webSocketTransport, ZetaError, type Transport, type ZetaClient, type ZetaDiscovery, type ZetaRole } from "@fulcrum/zeta";
import type { HostedTransport } from "./hostedTransport";
import { shellFetch } from "../shell";
import { teeRunEnds } from "./turnEnd";
import { joinPagesProject, MIGRATION_FEATURES, moveOldChats, PROJECT_INIT_FEATURE } from "./project";

/**
 * Connection states. Every waiting state carries `attempt` (failures in a row) and `retryAt` (epoch ms of the next
 * automatic try). `lost` marks failures that follow a connection this page had, so the UI can say "connection lost".
 */
export type ConnectionState =
  | { phase: "connecting"; attempt: number; lost: boolean; lastFailure?: "unresponsive" }
  | { phase: "connected"; authority: ZetaRole }
  | { phase: "not_running"; attempt: number; retryAt: number; lost: boolean }
  | { phase: "auth_failed"; reason: "origin" | "rejected"; origins: string[]; attempt: number; retryAt: number; lost: boolean }
  | { phase: "dropped"; attempt: number; retryAt: number; lost: true }
  | { phase: "unresponsive" | "incompatible" | "controller_taken"; attempt: number; retryAt: number; lost: boolean };

type AttemptFailure =
  | { type: "auth_failed"; reason: "origin" | "rejected"; origins: string[] }
  | { type: "not_running" | "unresponsive" | "incompatible" | "controller_taken" };

export type ConnectionEvent =
  | { type: "attempt" }
  | { type: "connected"; authority: ZetaRole }
  | (AttemptFailure & { now: number })
  | { type: "closed"; now: number };

/** The command that starts a server this page may connect to. The origin is exact: localhost and 127.0.0.1 differ. */

export const initialConnection: ConnectionState = { phase: "connecting", attempt: 0, lost: false };

/** 0.5 s, 1 s, 2 s, 4 s, 8 s, then every 10 s: quick after a blip, and cheap while the server stays down. */
export const backoff = (attempt: number) => Math.min(10_000, 500 * 2 ** Math.max(0, attempt - 1));

const attemptOf = (state: ConnectionState) => ("attempt" in state ? state.attempt : 0);
const lostOf = (state: ConnectionState) => state.phase === "connected" || ("lost" in state && state.lost);

/** observer wording is valid only after the server accepts the observer handshake. */
export const isObserverPresentation = (state: ConnectionState, retained: boolean) => retained && state.phase === "connected" && state.authority === "observer";

export function reduceConnection(state: ConnectionState, event: ConnectionEvent): ConnectionState {
  const lost = lostOf(state);
  switch (event.type) {
    case "attempt":
      return state.phase === "connected" ? state : { phase: "connecting", attempt: attemptOf(state), lost, ...(state.phase === "unresponsive" || (state.phase === "connecting" && state.lastFailure === "unresponsive") ? { lastFailure: "unresponsive" as const } : {}) };
    case "connected":
      return { phase: "connected", authority: event.authority };
    case "closed": {
      // connecting: the socket opened, then closed before the page adopted it (during project_init)
      const attempt = state.phase === "connected" ? 1 : state.phase === "connecting" ? state.attempt + 1 : 0;
      return attempt ? { phase: "dropped", attempt, retryAt: event.now + backoff(attempt), lost: true } : state;
    }

    default: {
      if (state.phase !== "connecting") return state; // failures only finish an attempt in flight
      const attempt = state.attempt + 1;
      const retryAt = event.now + backoff(attempt);
      if (event.type === "auth_failed") return { phase: "auth_failed", reason: event.reason, origins: event.origins, attempt, retryAt, lost };
      return { phase: event.type, attempt, retryAt, lost };
    }
  }
}

// zeta sends observers no "slot free" signal, so the refusal is a past result with its time: true for as long as it shows.
// the banner above already says why zeta is full and what to do, so this line says only when it was still full.
export const refusedReason = (at: number) => `zeta is still full at ${new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }).toLowerCase()}.`;

/** The reason when a takeover failed for any cause other than an occupied controller slot. */
export const TAKEOVER_FAILED = "could not take control. try again.";

export type ConnectionDeps = {
  /** The page origin the server's `--ws-origin` allowlist must contain. */
  origin: string;
  hosted?: HostedTransport;
  /** `{ start }` when zeta is not running and the server names the command that starts it. */
  discover?: () => Promise<ZetaDiscovery | { start: string } | null>;
  connect?: (discovery: ZetaDiscovery, role: ZetaRole, opened?: (close: () => void) => void, features?: readonly string[]) => Promise<ZetaClient>;
  /** Runs once the pages project is known: moves the chats that predate it (`moveOldChats`). */
  /** `"done"` stops further moves for this page load. */
  moveChats?: (projectId: string, open: () => Promise<ZetaClient>) => Promise<unknown>;
  now?: () => number;
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
  helloTimeoutMs?: number;
  initialPort?: number;
};

export type Connection = {
  readonly state: ConnectionState;
  /** The live client while `state.phase` is `connected`, else `null`. */
  readonly client: ZetaClient | null;
  readonly fixedSessionId: string | null;
  selectInteraction(active: boolean): void;
  /** The shell command that starts zeta for this achilles: the server's own hint (`make dev`, or the attached discovery
   * file), else `zeta serve` on the last port found (8765, zeta's documented port, before any). */
  readonly startCommand: string;
  subscribe(listener: () => void): () => void;
  /** Skips the wait before the next automatic try. */
  retryNow(): void;
  /** Reopens an observer page as controller, or keeps it as a live observer if zeta has no free control slot.
   * `null` when it took control or already has it. */
  takeControl(): Promise<string | null>;
  /** Runs `read` on the controller client. An observer (zeta was full at load) tries `takeControl` once first and keeps
   * control on success. A refusal sends no read. */
  withControl<T>(read: (client: ZetaClient) => Promise<T>): Promise<{ value: T } | { refused: string }>;
  /** Whether the last established authority was an observer. */
  readonly observerPresentation: boolean;
  stop(): void;
};

/** How long after a controller connects the old chats start to move into the pages project. */
export const MOVE_DELAY_MS = 5_000;

export const TELEMETRY_FEATURE = "telemetry_read_v1";
// with it, zeta's history keeps a sent image as a handle the page reads back in chunks, not as a bare file row
export const CONTENT_READ_FEATURE = "content_read";
/** A read zeta refused (-32003) because this tab fell back to observer: zeta was full when the tab connected. */
export const observerRefused = (client: unknown, error: unknown) => (client as { authority?: unknown } | null)?.authority === "observer" && (error as { code?: unknown } | null)?.code === -32003;
// the banner says what to do; a page body says only why it shows nothing
export const OBSERVER_READ_REASON = "this tab cannot read this while zeta is full.";

export const FEATURES = ["approval_history", "approval_reconnect", "delivery_id", "delivery_session_guard", "mcp_refresh_tools", "session_history_fidelity", "session_replay_seq", "in_flight_replay", "served_turn_end", "user_message_event", "user_message_delivery_id", "session_cwd", "session_mcp_bindings", "resume_attach", "session_park", "turn_reconnect", "tool_approval_origin", "serve_observers", "multi_controller", TELEMETRY_FEATURE, "library_read_v1", "library_write_v1", "session_history_read_v1", "session_history_backward", "list_sessions_paging", "session_in_scope", "projects", "projects-memory-v2", "project_writes_v1", "state_read_v1", "agent_run_catalog_v1", "child_runs", "child_run_control_v1", "child_run_history", "child_run_events", "home_settings_v1", "mcp_management_v1", "account_list_idle_v1", "send_images_delivery_id", "path_completion", "model_input_ids", "child_recovery", CONTENT_READ_FEATURE, "run_work", PROJECT_INIT_FEATURE];

export type ApprovalMode = "allow" | "ask";
export const isApprovalMode = (mode: unknown): mode is ApprovalMode => mode === "allow" || mode === "ask";
export const approvalLabel = (mode: ApprovalMode) => mode === "allow" ? "Yolo" : "Ask first";
type ApprovalHello = { enforceApprovals: boolean; defaultMode: ApprovalMode; persistentGrantsAllowed: boolean };
const negotiated = new WeakMap<ZetaClient, { requests: ReadonlySet<string>; approvals: ApprovalHello | null }>();

function parseApprovalHello(hello: unknown): ApprovalHello | null {
  if (!hello || typeof hello !== "object") return null;
  const { enforce_approvals, default_approval_mode, persistent_approval_grants_allowed } = hello as Record<string, unknown>;
  if (typeof enforce_approvals !== "boolean" || !isApprovalMode(default_approval_mode) || typeof persistent_approval_grants_allowed !== "boolean") return null;
  if (enforce_approvals && (default_approval_mode !== "ask" || persistent_approval_grants_allowed)) return null;
  return { enforceApprovals: enforce_approvals, defaultMode: default_approval_mode, persistentGrantsAllowed: persistent_approval_grants_allowed };
}

export const approvalHello = (client: ZetaClient | null) => client ? negotiated.get(client)?.approvals ?? null : null;

/** Zeta confirmed a new effective home default without a new handshake. */
export function confirmApprovalDefault(client: ZetaClient, mode: ApprovalMode) {
  const approvals = negotiated.get(client)?.approvals;
  if (approvals) approvals.defaultMode = mode;
}

export const supportsFeature = (client: ZetaClient, feature: string) => client.features.includes(feature);

/** Whether the server advertised this request method in its hello capabilities (per the negotiated protocol version). */
export const supportsRequest = (client: ZetaClient, request: string) => negotiated.get(client)?.requests.has(request) ?? false;

async function connectRole(discovery: ZetaDiscovery, role: ZetaRole, opened?: (close: () => void) => void, features: readonly string[] = FEATURES) {
  const url = new URL(discovery.url);
  for (const key of [...url.searchParams.keys()]) if (key.toLowerCase() === "token") url.searchParams.delete(key);
  const token = role === "controller" ? discovery.controller_token : discovery.observer_token;
  return connectTransport(webSocketTransport(url.toString(), ["zeta.v1", `zeta.bearer.${token}`]), role, opened, features);
}

async function connectTransport(open: Promise<Transport>, role: ZetaRole, opened: ((close: () => void) => void) | undefined, features: readonly string[]) {
  let transport: Transport;
  try { transport = await open; }
  catch { throw new ZetaError("connect_failed"); }
  opened?.(() => transport.close());
  const client: ZetaClient = createClient(teeRunEnds(transport, () => client), undefined, (handshaken, code) => new ZetaError(handshaken ? "closed" : "connect_failed", code));
  try {
    const hello = await client.hello([...features], role);
    negotiated.set(client, { requests: new Set(hello.capabilities?.requests ?? []), approvals: parseApprovalHello(hello) });
  }
  catch (error) {
    transport.close();
    const code = (error as { code?: unknown }).code;
    throw new ZetaError(code === -32001 ? "busy" : code === -32002 ? "version_mismatch" : "connect_failed", typeof code === "number" ? code : undefined);
  }
  return client;
}

type OpenClient = (pending: (close: () => void) => void) => Promise<ZetaClient>;
type OpenResult = { kind: "connected"; client: ZetaClient } | { kind: "busy" | "unresponsive" | "version_mismatch" | "rejected" };
type PreparedTransport = {
  openController: OpenClient;
  openObserver?: OpenClient;
  rejection: AttemptFailure;
  joinProject?: (client: ZetaClient) => Promise<boolean>;
};

function prepareHosted(hosted: HostedTransport): PreparedTransport | AttemptFailure {
  if (!hosted.fixedSessionId) return { type: "incompatible" };
  return {
    openController: (pending) => connectTransport(hosted.open(), "controller", pending, [...FEATURES, "shared_session_interaction"]),
    rejection: { type: "unresponsive" },
  };
}

/**
 * Finds the server through the dev-server handoff, connects, and reconnects with backoff after any failure or drop.
 * A fresh client per connection means a fresh store per session, so a reconnect rebuilds history instead of
 * appending to what the old socket left behind.
 */
export function createConnection({
  origin,
  hosted,
  discover = async () => {
    const response = await shellFetch("/api/zeta/discovery", { cache: "no-store" });
    if (response.ok) return await response.json();
    const start = (await response.json().catch(() => null))?.start;
    return typeof start === "string" ? { start } : null;
  },
  connect = connectRole,
  moveChats = moveOldChats,
  now = Date.now,
  setTimer = (callback, ms) => setTimeout(callback, ms),
  clearTimer = (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
  helloTimeoutMs = 15_000,
  initialPort = 8765,
}: ConnectionDeps): Connection {
  let state = initialConnection;
  let client: ZetaClient | null = null;
  let port = initialPort;
  let start: string | null = null;
  let timer: unknown = null;
  let generation = 0;
  let stopped = false;
  let retainedObserver = false;
  let liveTransport: PreparedTransport | null = null;
  let moveTimer: unknown = null;
  let movesDone = false;
  let takingControl = false;
  let interaction = false;
  const listeners = new Set<() => void>();
  const send = (event: ConnectionEvent) => {
    if (event.type !== "connected" && event.type !== "closed" && event.type !== "attempt") retainedObserver = false;
    const next = reduceConnection(state, event);
    if (next === state) return;
    state = next;
    if ("retryAt" in state) schedule(state.retryAt - now());
    listeners.forEach((listener) => listener());
  };
  const schedule = (ms: number) => {
    if (timer !== null) clearTimer(timer);
    timer = setTimer(() => { timer = null; void attempt(); }, Math.max(0, ms));
  };
  const openRole = async (open: OpenClient): Promise<OpenResult> => {
    let timedOut = false;
    let closePending = () => {};
    let connectTimeout: unknown = null;
    const pending = (close: () => void) => { closePending = close; };
    try {
      const opened = await Promise.race([
        open(pending).then((value) => { if (timedOut) value.close(); return value; }),
        new Promise<never>((_, reject) => { connectTimeout = setTimer(() => { timedOut = true; closePending(); reject(new Error("hello timeout")); }, helloTimeoutMs); }),
      ]);
      return { kind: "connected", client: opened };
    } catch (error) {
      if (timedOut) return { kind: "unresponsive" };
      const kind = error instanceof ZetaError ? error.kind : "connect_failed";
      return { kind: kind === "busy" || kind === "version_mismatch" ? kind : "rejected" };
    } finally { if (connectTimeout !== null) clearTimer(connectTimeout); }
  };
  // before "connected", so the first new_session already joins the pages project. fulcrum tells only the close listeners
  // present at close time, so listen before the await: `false` means the socket closed during the call.
  const joinProject = async (next: ZetaClient, discovery: ZetaDiscovery) => {
    const root = (discovery as ZetaDiscovery & { pages_root?: unknown }).pages_root;
    if (typeof root !== "string") return true;
    let dropped = false;
    const off = next.onClose(() => { dropped = true; });
    let projectId: string | null = null;
    try { projectId = await joinPagesProject(next, root); } finally { off(); }
    // in the background, after a pause: the page first opens its own chat (an old one too), and the move then skips it
    if (projectId && !dropped && moveTimer === null && !movesDone) moveTimer = setTimer(() => {
      moveTimer = null;
      if (!stopped) void moveChats(projectId, () => connect(discovery, "controller", undefined, MIGRATION_FEATURES))
        .then((result) => { if (result === "done") movesDone = true; });
    }, MOVE_DELAY_MS);
    return !dropped;
  };
  const prepareDirect = async (current: () => boolean): Promise<PreparedTransport | AttemptFailure | null> => {
    const discovery = await discover().catch(() => null);
    if (!current()) return null;
    if (!discovery) return { type: "not_running" };
    if (!("url" in discovery)) {
      start = discovery.start;
      return { type: "not_running" };
    }
    const rejected = { type: "auth_failed", reason: "rejected" } as const;
    try { port = Number(new URL(discovery.url).port) || port; }
    catch { return { ...rejected, origins: [] }; }
    // An origin the allowlist lacks fails at the upgrade with no detail, so name it before trying.
    if (discovery.origins.length && !discovery.origins.includes(origin))
      return { type: "auth_failed", reason: "origin", origins: discovery.origins };
    return {
      openController: (pending) => connect(discovery, "controller", pending),
      openObserver: (pending) => connect(discovery, "observer", pending),
      rejection: { ...rejected, origins: discovery.origins },
      joinProject: (next) => joinProject(next, discovery),
    };
  };
  const prepare = hosted ? () => prepareHosted(hosted) : prepareDirect;
  const negotiateRole = async (transport: PreparedTransport, current: () => boolean) => {
    const opened = await openRole(transport.openController);
    // Only the direct adapter can fall back to observer when all controller slots are full.
    if (transport.openObserver && opened.kind === "busy" && current())
      return { opened: await openRole(transport.openObserver), authority: "observer" as const };
    return { opened, authority: "controller" as const };
  };
  const adopt = (next: ZetaClient, transport: PreparedTransport, authority: ZetaRole) => {
    const previous = client;
    client = next;
    liveTransport = transport;
    previous?.close();
    (next as ZetaClient & { authority?: ZetaRole }).authority = authority;
    next.onClose(() => {
      if (client !== next) return;
      client = null;
      send({ type: "closed", now: now() });
    });
    retainedObserver = authority === "observer";
    send({ type: "connected", authority });
  };
  const attempt = async () => {
    if (stopped || state.phase === "connected") return;
    const mine = ++generation;
    send({ type: "attempt" });
    const current = () => mine === generation && !stopped;
    const transport = await prepare(current);
    if (!current() || !transport) return;
    if ("type" in transport) return send({ ...transport, now: now() });
    const { opened, authority } = await negotiateRole(transport, current);
    if (!current()) return opened.kind === "connected" ? opened.client.close() : undefined;
    // both the controller and the observer hello were refused: zeta has no free slot of either kind
    if (opened.kind === "busy") return send({ type: "controller_taken", now: now() });
    if (opened.kind === "unresponsive") return send({ type: "unresponsive", now: now() });
    // -32002 "protocol_mismatch": the only case that is a real version mismatch.
    if (opened.kind === "version_mismatch") return send({ type: "incompatible", now: now() });
    if (opened.kind !== "connected") return send({ ...transport.rejection, now: now() });
    const open = authority !== "controller" || !transport.joinProject || await transport.joinProject(opened.client);
    if (!current()) return opened.client.close();
    if (!open) return send({ type: "closed", now: now() });
    adopt(opened.client, transport, authority);
  };
  void attempt();
  const connection: Connection = {
    get state() { return state; },
    get client() { return client; },
    fixedSessionId: hosted?.fixedSessionId ?? null,
    selectInteraction(active) {
      if (!connection.fixedSessionId || stopped || active === interaction) return;
      interaction = active;
      // An interaction join needs an unattached controller; leaving must revoke the participant lease.
      const previous = client;
      client = null;
      previous?.close();
      if (timer !== null) { clearTimer(timer); timer = null; }
      state = initialConnection;
      void attempt();
    },
    get startCommand() { return start ?? `zeta serve --ws ${port} --ws-origin ${origin}`; },
    get observerPresentation() { return retainedObserver; },
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    retryNow() {
      if (state.phase === "connected" || state.phase === "connecting" || stopped) return;
      if (timer !== null) { clearTimer(timer); timer = null; }
      void attempt();
    },
    async withControl(read) {
      if (takingControl) return { refused: TAKEOVER_FAILED };
      const reason = await connection.takeControl();
      const controller = client;
      if (reason !== null || !controller || state.phase !== "connected" || state.authority !== "controller")
        return { refused: reason ?? TAKEOVER_FAILED };
      return { value: await read(controller) };
    },
    async takeControl() {
      if (stopped || takingControl) return null;
      if (state.phase === "connected" && state.authority === "controller") return null;
      // the banner can show while the observer socket reconnects: a click then says so instead of doing nothing
      if (state.phase !== "connected" || !client || !liveTransport) return TAKEOVER_FAILED;
      const observer = client;
      const transport = liveTransport;
      takingControl = true;
      // Keep the live observer until a controller handshake actually succeeds.
      const opened = await openRole(transport.openController);
      const open = opened.kind !== "connected" || !transport.joinProject || await transport.joinProject(opened.client);
      takingControl = false;
      if (stopped || client !== observer) {
        if (opened.kind === "connected") opened.client.close();
        // the observer socket was replaced during the attempt: still say the click did not take control
        return stopped ? null : opened.kind === "busy" ? refusedReason(now()) : TAKEOVER_FAILED;
      }
      if (opened.kind !== "connected") return opened.kind === "busy" ? refusedReason(now()) : TAKEOVER_FAILED;
      // the controller socket closed during project_init: keep the working observer
      if (!open) return TAKEOVER_FAILED;
      adopt(opened.client, transport, "controller");
      return null;
    },
    stop() {
      stopped = true;
      generation++;
      if (timer !== null) clearTimer(timer);
      if (moveTimer !== null) clearTimer(moveTimer);
      const open = client;
      client = null;
      open?.close();
    },
  };
  return connection;
}
