import type { Transport, ZetaClient } from "@fulcrum/zeta";
import { pageBinding, rebindPage, runningSession } from "./session";
import { isApprovalMode, type ApprovalMode } from "./connection";
import { takeParkedEvent } from "./parked";

type RunEndListener = (sessionId: string) => void;
const runEndListeners = new WeakMap<object, Set<RunEndListener>>();
const listenersOf = (client: object) => {
  let listeners = runEndListeners.get(client);
  if (!listeners) runEndListeners.set(client, listeners = new Set());
  return listeners;
};

/** Reports zeta's `agent_end` frames (any session) in arrival order, after `client` has dispatched each one. */
function publishRunEnd(client: object, sessionId: string) {
  for (const listener of [...listenersOf(client)]) listener(sessionId);
}

/**
 * The transport for one client, with every `agent_end` frame reported to `onRunEnd` listeners and every
 * `parked_session_changed` frame given to the parked owner instead of fulcrum. fulcrum's stores
 * notify once per animation frame, so a whole short turn can pass without a render ever seeing it run: turn ends are
 * read here, off the socket, never from render snapshots.
 */
export function teeRunEnds(transport: Transport, client: () => object | null): Transport {
  return {
    ...(transport.ready ? { ready: transport.ready } : {}),
    send: (text) => transport.send(text),
    close: () => transport.close(),
    ...(transport.onClose ? { onClose: (callback: (code?: number) => void) => transport.onClose!(callback) } : {}),
    onMessage: (callback) => transport.onMessage((text) => {
      if (takeParkedEvent(client(), text)) return;
      // run_work's live events are for the background-task list, not the transcript: fulcrum would show each one as an
      // unknown-event row. achilles shows no todo list, so todo_updated stops here too
      if (takeRunWorkEvent(client(), text)) return;
      callback(text);
      publishSettingsEvent(client(), text);
      if (!text.includes('"agent_end"')) return;
      let frame: { method?: unknown; params?: { event?: unknown; session_id?: unknown } };
      try { frame = JSON.parse(text); } catch { return; }
      const owner = client();
      if (owner && frame.method === "event" && frame.params?.event === "agent_end" && typeof frame.params.session_id === "string") publishRunEnd(owner, frame.params.session_id);
    }),
  };
}

type SettingsListener = (sessionId: string, settings: { model: string; approvalMode: ApprovalMode }) => void;
const settingsListeners = new WeakMap<object, Set<SettingsListener>>();

export function onSessionSettingsChanged(client: object, listener: SettingsListener): () => void {
  let listeners = settingsListeners.get(client);
  if (!listeners) settingsListeners.set(client, listeners = new Set());
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

const exactKeys = (value: object, ...keys: string[]) =>
  Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));

// Fulcrum must receive the original notification to advance its replay sequence.
function publishSettingsEvent(client: object | null, text: string) {
  if (!client || !text.includes('"session_settings_changed"')) return;
  let frame: { jsonrpc?: unknown; method?: unknown; params?: {
    event?: unknown; session_id?: unknown; stream_id?: unknown; seq?: unknown;
    data?: { model?: unknown; approval_mode?: unknown } | null;
  } | null } | null;
  try { frame = JSON.parse(text); } catch { return; }
  const params = frame?.params;
  if (frame?.jsonrpc !== "2.0" || frame.method !== "event" || params?.event !== "session_settings_changed") return;
  const { session_id, stream_id, seq, data } = params;
  if (exactKeys(frame, "jsonrpc", "method", "params") &&
      ((typeof stream_id === "string" && typeof seq === "number" && Number.isSafeInteger(seq) && seq > 0 && exactKeys(params, "event", "session_id", "data", "stream_id", "seq")) ||
        exactKeys(params, "event", "session_id", "data")) &&
      typeof session_id === "string" && /^[0-9a-f]{32}$/.test(session_id) &&
      data && typeof data === "object" && exactKeys(data, "model", "approval_mode") &&
      typeof data.model === "string" && data.model.length > 0 && isApprovalMode(data.approval_mode)) {
    for (const listener of [...settingsListeners.get(client) ?? []]) listener(session_id, { model: data.model, approvalMode: data.approval_mode });
  }
}

const taskListeners = new WeakMap<object, Set<RunEndListener>>();
function takeRunWorkEvent(owner: object | null, text: string) {
  if (!text.includes('"background_task_updated"') && !text.includes('"todo_updated"')) return false;
  let frame: { method?: unknown; params?: { event?: unknown; session_id?: unknown } };
  try { frame = JSON.parse(text); } catch { return false; }
  const event = frame.params?.event;
  if (frame.method !== "event" || (event !== "background_task_updated" && event !== "todo_updated")) return false;
  const sessionId = frame.params?.session_id;
  if (owner && event === "background_task_updated" && typeof sessionId === "string") for (const listener of [...taskListeners.get(owner) ?? []]) listener(sessionId);
  return true;
}
/** Calls `listener` with the session id of every `background_task_updated` frame (feature `run_work`) until the returned function runs. */
export function onTaskUpdate(client: object, listener: RunEndListener): () => void {
  let listeners = taskListeners.get(client);
  if (!listeners) taskListeners.set(client, listeners = new Set());
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Calls `listener` with the session id of every `agent_end` frame, in arrival order, until the returned function runs. */
export function onRunEnd(client: object, listener: RunEndListener): () => void {
  const listeners = listenersOf(client);
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Calls `ended` once when zeta is not running `sessionId`'s turn: on its `agent_end`, or at once if a status read shows it is not running. */
export function whenTurnEnds(client: ZetaClient, sessionId: string, ended: () => void): () => void {
  let done = false;
  const finish = () => { if (done) return; done = true; unsubscribe(); ended(); };
  const unsubscribe = onRunEnd(client, (id) => { if (id === sessionId) finish(); });
  void runningSession(client).then((running) => { if (running !== sessionId) finish(); }, () => {});
  return () => { done = true; unsubscribe(); };
}

type Clock = Pick<typeof globalThis, "setTimeout" | "clearTimeout">;
type TurnEndInput = {
  client: ZetaClient;
  sessionId: string;
  binding: ReturnType<typeof pageBinding>;
  settled: () => void;
  failed: (caught: unknown) => void;
  clock?: Clock;
};

// zeta can still refuse resume just after agent_end while it finishes the turn, and no frame follows: a refusal is
// tried again after a short wait, this many times; the next run end starts the count again
export const TURN_END_RETRY_LIMIT = 5;
const TURN_END_RETRY_MS = 300;
const TURN_RUNNING = -32004;
const refusedByTurn = (caught: unknown) => (caught as { code?: unknown } | null)?.code === TURN_RUNNING;

/**
 * Re-send the page binding once zeta is idle. Try at once and again when a turn ends or zeta is still busy.
 * Tries never overlap.
 */
export function createTurnEndOwner({ client, sessionId, binding, settled, failed, clock = globalThis }: TurnEndInput) {
  let rebound = false;
  let disposed = false;
  let retries = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running: Promise<void> | null = null;
  let again = false;
  const clearTimer = () => { if (timer !== null) clock.clearTimeout(timer); timer = null; };
  const refused = () => {
    if (disposed || retries >= TURN_END_RETRY_LIMIT) return;
    retries += 1;
    timer = clock.setTimeout(() => { timer = null; void attempt(); }, TURN_END_RETRY_MS);
  };
  const once = async () => {
    if (rebound) return;
    if (await runningSession(client) !== null) return refused();
    if (disposed) return;
    try { await rebindPage(client, sessionId, binding); }
    catch (caught) { if (refusedByTurn(caught)) return refused(); throw caught; }
    rebound = true;
    if (!disposed) settled();
  };
  const attempt = (): Promise<void> => {
    if (disposed) return Promise.resolve();
    if (running) { again = true; return running; }
    clearTimer();
    running = (async () => {
      try {
        do { again = false; await once(); } while (again && !disposed);
      } catch (caught) { if (!disposed) failed(caught); }
      finally { running = null; }
    })();
    return running;
  };
  const unsubscribe = onRunEnd(client, () => { retries = 0; void attempt(); });
  void attempt();
  return {
    dispose() { disposed = true; clearTimer(); unsubscribe(); },
  };
}
