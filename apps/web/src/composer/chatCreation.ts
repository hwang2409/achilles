import type { ZetaClient } from "@fulcrum/zeta";
import { chatQueues } from "./chatQueues";
import { applyApprovalMode, pageBinding, swapRefusal } from "../zeta/session";

type ChatPurpose = "chat" | "page_build";
/** The queue and draft key of a page's composer before its first send creates the chat: one per purpose. */
export const newChatKey = (pageId: string, purpose?: ChatPurpose) => `${purpose === "page_build" ? "build" : "new"}:${pageId}`;

const STORAGE_KEY = "achilles-pending-chats";
const MODE_STORAGE_KEY = "achilles-pending-create-modes";
// sessions zeta created whose create stopped (stale or discarded) before its chat row was saved: each is registered until the server has it
const OWED_STORAGE_KEY = "achilles-unregistered-chats";
const stages = ["created", "registered", "approvalApplied", "mapped", "attached", "modeApplied"] as const;
type Stage = typeof stages[number];

export type PendingChat = { sessionId: string; pageId: string; mode: "ask" | "allow"; purpose?: ChatPurpose; fromPane?: true; stage: Stage; expectedSessionId?: string | null; mappedSessionId?: string; lastError?: string };
export type ChatCreationInput = { client: ZetaClient; pageId: string; credential: string; cwd: string; mode: "ask" | "allow"; purpose?: ChatPurpose; fromPane?: true; mapExpectedSessionId?: string | null };
type Storage = Pick<globalThis.Storage, "getItem" | "setItem"> & Partial<Pick<globalThis.Storage, "removeItem">>;
type AttachedChat = { sessionId: string };
/**
 * One create of a page's first chat. `current`: the selection that asked is still shown; the owner checks it before
 * every step (new_session, register, settings, mapping, attach, create mode) and stops a stale create for good.
 * `create: false` only finishes the page's pending create. The page's new-chat queue (`new:<page>`) moves to the chat
 * that the page opens afterwards: the created chat, or the chat a stale create already mapped as home.
 */
export type CreateRequest<T extends AttachedChat> = {
  input: ChatCreationInput;
  current: () => boolean;
  connected?: () => boolean;
  attach: (sessionId: string) => Promise<T>;
  applyCreateMode?: (attached: T, enabled: boolean) => Promise<T>;
  publishReady?: (attached: T) => Promise<void> | void;
  create?: boolean;
};
/** The page no longer shows what started this create (another chat opened): it stopped before touching zeta again and forgot its record. */
export class StaleCreation extends Error { constructor() { super("another chat opened before this chat was created, so the message was not sent"); } }
type Fetch = typeof fetch;

function isPendingChat(value: unknown): value is PendingChat {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  const hasMapping = Object.hasOwn(record, "expectedSessionId")
    && (record.expectedSessionId === null || typeof record.expectedSessionId === "string");
  return typeof record.sessionId === "string" && record.sessionId.length > 0
    && typeof record.pageId === "string" && record.pageId.length > 0
    && (record.mode === "ask" || record.mode === "allow")
    && (!Object.hasOwn(record, "purpose") || record.purpose === "chat" || record.purpose === "page_build")
    && (!Object.hasOwn(record, "fromPane") || record.fromPane === true)
    && stages.includes(record.stage as Stage)
    && (!Object.hasOwn(record, "expectedSessionId") || hasMapping)
    && (!Object.hasOwn(record, "lastError") || typeof record.lastError === "string")
    && (!(record.stage === "mapped" || (Object.hasOwn(record, "expectedSessionId") && (["attached", "modeApplied"] as Stage[]).includes(record.stage as Stage))) || (hasMapping && typeof record.mappedSessionId === "string" && record.mappedSessionId.length > 0));
}

function readRecords(storage: Storage): PendingChat[] {
  try {
    const parsed = JSON.parse(storage.getItem(STORAGE_KEY) ?? "[]") as unknown;
    return Array.isArray(parsed) ? parsed.filter(isPendingChat) : [];
  } catch { return []; }
}

function writeRecords(storage: Storage, records: PendingChat[]) {
  if (records.length) storage.setItem(STORAGE_KEY, JSON.stringify(records));
  else storage.removeItem?.(STORAGE_KEY);
}

function readModes(storage: Storage): Record<string, boolean> {
  try {
    const parsed = JSON.parse(storage.getItem(MODE_STORAGE_KEY) ?? "{}") as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, boolean] => typeof entry[1] === "boolean"));
  } catch { return {}; }
}

function writeModes(storage: Storage, modes: Record<string, boolean>) {
  if (Object.keys(modes).length) storage.setItem(MODE_STORAGE_KEY, JSON.stringify(modes));
  else storage.removeItem?.(MODE_STORAGE_KEY);
}

type OwedChat = { sessionId: string; pageId: string; purpose?: ChatPurpose; fromPane?: true };

function readOwed(storage: Storage): OwedChat[] {
  try {
    const parsed = JSON.parse(storage.getItem(OWED_STORAGE_KEY) ?? "[]") as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is OwedChat => typeof item?.sessionId === "string" && typeof item?.pageId === "string") : [];
  } catch { return []; }
}

function writeOwed(storage: Storage, owed: OwedChat[]) {
  if (owed.length) storage.setItem(OWED_STORAGE_KEY, JSON.stringify(owed));
  else storage.removeItem?.(OWED_STORAGE_KEY);
}

export function createChatCreationOwner(storage: Storage = localStorage, request: Fetch = fetch) {
  const running = new Map<string, Promise<AttachedChat>>();
  const listeners = new Set<() => void>();
  const snapshots = new Map<string, { pending: PendingChat | null; error: string | null; createMode: boolean | undefined }>();
  const volatile = new Map<string, PendingChat>();
  const keyOf = (pageId: string, purpose: ChatPurpose = "chat") => `${purpose}:${pageId}`;
  const recordKey = (record: PendingChat) => keyOf(record.pageId, record.purpose);
  const pending = (key: string) => volatile.get(key) ?? readRecords(storage).find((record) => recordKey(record) === key) ?? null;
  const makeSnapshot = (pageId: string, purpose: ChatPurpose | undefined, record: PendingChat | null) =>
    ({ pending: record, error: record?.lastError ?? null, createMode: purpose === "page_build" ? undefined : readModes(storage)[pageId] });
  const publish = (pageId: string, purpose: ChatPurpose | undefined, record: PendingChat | null) => {
    snapshots.set(keyOf(pageId, purpose), makeSnapshot(pageId, purpose, record));
    listeners.forEach((listener) => listener());
  };
  const save = (record: PendingChat) => {
    const key = recordKey(record);
    volatile.set(key, record);
    const records = readRecords(storage).filter((item) => recordKey(item) !== key);
    records.push(record);
    writeRecords(storage, records);
    publish(record.pageId, record.purpose, record);
  };
  const clearDurable = (key: string) => {
    writeRecords(storage, readRecords(storage).filter((record) => recordKey(record) !== key));
  };
  const complete = (pageId: string, purpose?: ChatPurpose) => {
    volatile.delete(keyOf(pageId, purpose));
    publish(pageId, purpose, null);
  };
  const advance = (record: PendingChat, change: Partial<PendingChat>) => {
    const { lastError: _lastError, ...current } = record;
    return { ...current, ...change } as PendingChat;
  };

  const forget = (pageId: string, purpose?: ChatPurpose) => { clearDurable(keyOf(pageId, purpose)); complete(pageId, purpose); };
  // `fromPane`: the page's own chat pane made it, so that pane lists it (home's plain chats stay out of home's pane)
  const register = (pageId: string, sessionId: string, purpose?: ChatPurpose, fromPane?: true) => request(`/api/pages/${encodeURIComponent(pageId)}/chats`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ session_id: sessionId, purpose, ...(fromPane && { from_pane: true }) }),
  });
  // registers every owed session; one stays owed until the server has its row (ok), or cannot take it (page gone, or another page's)
  const settle = async () => {
    for (const owed of readOwed(storage)) {
      try {
        const response = await register(owed.pageId, owed.sessionId, owed.purpose, owed.fromPane === true || undefined);
        if (!response.ok && response.status !== 404 && response.status !== 409) throw new Error(`could not save chat (${response.status})`);
        writeOwed(storage, readOwed(storage).filter((item) => item.sessionId !== owed.sessionId));
      } catch (caught) { console.error("could not save the chat of a stopped create; it is retried on the next create", caught); }
    }
  };
  // never throws: it runs while a create stops, and that create's own error is the one to show
  const owe = (record: PendingChat) => {
    try {
      writeOwed(storage, [...readOwed(storage).filter((item) => item.sessionId !== record.sessionId), { sessionId: record.sessionId, pageId: record.pageId, purpose: record.purpose, ...(record.fromPane && { fromPane: true }) }]);
    } catch (caught) { console.error("could not keep the chat of a stopped create", caught); }
    void settle();
  };

  const ensure = <T extends AttachedChat>({ input, current, connected = () => true, attach, applyCreateMode, publishReady = () => {}, create = true }: CreateRequest<T>): Promise<T> | null => {
    const key = keyOf(input.pageId, input.purpose);
    const ordinary = input.purpose !== "page_build";
    const active = running.get(key);
    if (active) return active as Promise<T>;
    const existing = pending(key);
    if (!create && !existing) return null;
    // an attachment that is already stale starts nothing and keeps the page's pending record
    if (!current()) return Promise.reject(new StaleCreation());
    // zeta serves one attached session, so a create whose page moved on must not touch zeta or the page again
    const live = () => {
      if (current()) return;
      // the home mapping names this create's own chat, so the page opens it now: its new-chat rows go there. a chat
      // another tab mapped (409) was not written for: they stay in the new-chat box
      const stale = pending(key);
      if (stale?.mappedSessionId && stale.mappedSessionId === stale.sessionId) chatQueues.created(`new:${input.pageId}`, stale.sessionId);
      // zeta has this session but the server has no chat row for it yet: register it, or it is lost
      if (stale?.stage === "created") owe(stale);
      forget(input.pageId, input.purpose);
      throw new StaleCreation();
    };
    const step = <R>(run: () => Promise<R>) => {
      live();
      if (!connected()) throw new Error("zeta disconnected while creating the chat");
      return run();
    };
    if (readOwed(storage).length) void settle();
    const operation = (async () => {
      let record = existing;
      if (!record) {
        // with session_park, zeta keeps this tab's busy chat running (parked) and starts the new one
        const result = await step(() => input.client.request("new_session", pageBinding(input.credential, input.cwd)).catch((caught) => { throw swapRefusal(caught); })) as { session?: { session_id?: string } };
        const sessionId = result.session?.session_id;
        if (!sessionId) throw new Error("zeta did not return a session id");
        // saved before the staleness check, so a stale create still registers the session it made
        record = { sessionId, pageId: input.pageId, mode: input.mode, purpose: input.purpose, ...(input.fromPane && { fromPane: true }), stage: "created", ...(Object.hasOwn(input, "mapExpectedSessionId") ? { expectedSessionId: input.mapExpectedSessionId } : {}) }; save(record);
        live();
      }
      if (record.stage === "created") {
        const { sessionId, purpose, fromPane } = record;
        const response = await step(() => register(input.pageId, sessionId, purpose, fromPane));
        if (!response.ok) throw new Error(`could not save chat (${response.status})`);
        record = advance(record, { stage: "registered" }); save(record);
      }
      if (record.stage === "registered") {
        const { sessionId, mode } = record;
        const approval = await step(() => applyApprovalMode(input.client, sessionId, mode));
        if (approval.pending) throw new Error("the creation approval mode is waiting for the session to become idle");
        if (approval.approvalMode !== mode) throw new Error("zeta did not confirm the new chat’s approval mode");
        record = advance(record, { stage: "approvalApplied" }); save(record);
      }
      if (record.stage === "approvalApplied" && Object.hasOwn(record, "expectedSessionId")) {
        const { sessionId, expectedSessionId } = record;
        const response = await step(() => request(`/api/pages/${encodeURIComponent(input.pageId)}/session`, {
          method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ expected_session_id: expectedSessionId, session_id: sessionId }),
        }));
        if (!response.ok && response.status !== 409) throw new Error(`could not save session mapping (${response.status})`);
        const mappedSessionId = response.status === 409 ? ((await response.json()) as { session_id: string }).session_id : sessionId;
        record = advance(record, { stage: "mapped", mappedSessionId }); save(record);
      }
      const target = record.mappedSessionId ?? record.sessionId;
      let attached = await step(() => attach(target));
      record = advance(record, { stage: "attached" }); save(record);
      const createMode = ordinary ? readModes(storage)[input.pageId] : undefined;
      if (createMode !== undefined && applyCreateMode) {
        const shown = attached;
        attached = await step(() => applyCreateMode(shown, createMode));
        record = advance(record, { stage: "modeApplied" }); save(record);
      }
      if (createMode !== undefined) {
        const modes = readModes(storage); delete modes[input.pageId]; writeModes(storage, modes);
      }
      clearDurable(key);
      // before the chat renders, so its composer takes the new-chat queue; only into this create's own chat (not a 409 one)
      if (attached.sessionId === record.sessionId) chatQueues.created(newChatKey(input.pageId, input.purpose), attached.sessionId);
      await publishReady(attached);
      complete(input.pageId, input.purpose);
      return attached;
    })().catch((caught) => {
      if (caught instanceof StaleCreation) throw caught;
      live(); // a failure after the page moved on (a stale attach included) stops this create for good
      const retained = pending(key);
      if (retained) save({ ...retained, lastError: caught instanceof Error ? caught.message : String(caught) });
      throw caught;
    });
    running.set(key, operation);
    void operation.finally(() => { if (running.get(key) === operation) running.delete(key); }).catch(() => {});
    return operation;
  };

  return {
    status(pageId: string, purpose?: ChatPurpose) {
      const key = keyOf(pageId, purpose);
      let snapshot = snapshots.get(key);
      if (!snapshot) { snapshot = makeSnapshot(pageId, purpose, pending(key)); snapshots.set(key, snapshot); }
      return snapshot;
    },
    subscribe(listener: () => void) { listeners.add(listener); return () => listeners.delete(listener); },
    setCreateMode(pageId: string, enabled: boolean) {
      writeModes(storage, { ...readModes(storage), [pageId]: enabled });
      publish(pageId, undefined, pending(keyOf(pageId)));
    },
    ensure,
    /** Drop the page's failed create, so the page opens on its empty state with the new-chat draft. */
    discard(pageId: string) {
      if (running.has(keyOf(pageId))) return;
      const record = pending(keyOf(pageId));
      if (record?.stage === "created") owe(record);
      forget(pageId);
    },
  };
}

export type ChatCreationOwner = ReturnType<typeof createChatCreationOwner>;
