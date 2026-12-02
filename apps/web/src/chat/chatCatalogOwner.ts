import type { ZetaClient } from "@fulcrum/zeta";
import { supportsFeature, type Connection } from "../zeta/connection";
import type { RowState } from "../zeta/rowState";

/** One `/api/chats` row: the chats achilles knows, newest first. */
export type ApiChat = {
  session_id: string;
  page_id: string;
  page_title: string;
  purpose: "chat" | "page_build";
  title: string | null;
  first_title: string | null;
  updated_at: string;
  last_state: RowState | null;
  /** bumped by each state write: a compare-and-set reads it */
  state_version: number;
  /** set while the chat is archived: hidden from Chats and search, listed under Archived chats */
  archived_at: string | null;
};
/** What zeta's `list_sessions` says about one session: `in_scope` null or absent is unknown. */
export type ChatScope = { inScope: boolean | null; resident: boolean };
export const OTHER_PROJECT = "other project · open it in zeta";
export type CatalogRow = {
  sessionId: string;
  title: string;
  state: ApiChat["last_state"];
  /** twin context or the last update, even when meta shows a state */
  detail: string;
  /** the row's meta: a state, OTHER_PROJECT, what tells a twin apart, page/build context, or when it last changed */
  meta: string;
  attention: boolean;
  /** set only for chats that share a title in one list: what tells them apart */
  twin: string | null;
  usable: boolean;
};
export type ChatList = {
  phase: "loading" | "ready" | "error";
  chats: ApiChat[];
  next: string | null;
  more: "idle" | "loading" | "error";
};
export type CatalogSnapshot = {
  list: ChatList;
  archived: ChatList;
  search: ChatList & { query: string };
  scopes: ReadonlyMap<string, ChatScope>;
};

/** zeta refuses to resume a session outside this serve's project unless this serve holds it; unknown scope stays usable. */
export const usable = (scope: ChatScope | undefined) => !(scope?.inScope === false && !scope.resident);

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
/** One `list_sessions` row, read defensively: a malformed flag reads as unknown, never as another project's. */
export function sessionScope(v: unknown): [string, ChatScope] | null {
  if (!isObject(v) || typeof v.session_id !== "string" || !v.session_id) return null;
  return [v.session_id, { inScope: typeof v.in_scope === "boolean" ? v.in_scope : null, resident: v.resident === true }];
}

const clock = new Intl.DateTimeFormat([], { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const weekday = new Intl.DateTimeFormat([], { weekday: "short" });
const monthDay = new Intl.DateTimeFormat([], { month: "short", day: "numeric" });
const withYear = new Intl.DateTimeFormat([], { month: "short", day: "numeric", year: "numeric" });
function when(iso: string, now: Date, exact: boolean) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const days = (new Date(now).setHours(0, 0, 0, 0) - new Date(date).setHours(0, 0, 0, 0)) / 86_400_000;
  const day = days === 0 ? "" : days > 0 && days < 7 ? weekday.format(date) : (date.getFullYear() === now.getFullYear() ? monthDay : withYear).format(date);
  return exact || !day ? [day, clock.format(date)].filter(Boolean).join(" ") : day;
}

/** A chat's title as every list shows it. */
export const titleOf = (chat: ApiChat) => chat.title?.trim() || chat.first_title?.trim() || "Untitled chat";
const states: Partial<Record<RowState, string>> = { approval: "approval", running: "running", failed: "failed" };

/** The row model the sidebar and the palette share: list order and keys are the server's; zeta's scope only greys rows. */
export function catalogRows(chats: readonly ApiChat[], scopes: ReadonlyMap<string, ChatScope>, now = new Date()): CatalogRow[] {
  const seen = new Set<string>();
  const unique = chats.filter((chat) => !seen.has(chat.session_id) && seen.add(chat.session_id));
  const byTitle = new Map<string, ApiChat[]>();
  for (const chat of unique) {
    const key = titleOf(chat).toLowerCase();
    byTitle.set(key, [...byTitle.get(key) ?? [], chat]);
  }
  const twins = new Map<string, string>();
  for (const group of byTitle.values()) {
    if (group.length < 2) continue;
    const labels = group.map((chat) => `${when(chat.updated_at, now, true)} · ${chat.page_title}`);
    group.forEach((chat, index) => {
      const same = labels.filter((label) => label === labels[index]).length;
      const order = labels.slice(0, index + 1).filter((label) => label === labels[index]).length;
      twins.set(chat.session_id, same > 1 ? `${labels[index]} · ${order} of ${same}` : labels[index]!);
    });
  }
  return unique.map((chat) => {
    const ok = usable(scopes.get(chat.session_id));
    const state = chat.last_state ? states[chat.last_state] : undefined;
    const twin = twins.get(chat.session_id) ?? null;
    const detail = twin ?? when(chat.updated_at, now, false);
    const context = chat.purpose === "page_build" ? "page build" : chat.page_id !== "home" ? chat.page_title : undefined;
    return {
      sessionId: chat.session_id,
      title: titleOf(chat),
      state: chat.last_state,
      detail,
      meta: !ok ? OTHER_PROJECT : state ?? twin ?? context ?? detail,
      attention: ok && chat.last_state === "approval",
      twin,
      usable: ok,
    };
  });
}

type Options = {
  connection?: Pick<Connection, "client" | "subscribe">;
  fetcher?: typeof fetch;
};
const LIST_PAGE = 50;
const SEARCH_PAGE = 20;
const empty: ChatList = { phase: "ready", chats: [], next: null, more: "idle" };

/** Owns the chat catalog: the sidebar's paged list, the archived chats, the palette's search, and zeta's scope per session. No DOM. */
export function createChatCatalogOwner({ connection, fetcher = fetch }: Options = {}) {
  let snapshot: CatalogSnapshot = { list: { ...empty, phase: "loading" }, archived: { ...empty, phase: "loading" }, search: { ...empty, query: "" }, scopes: new Map() };
  const listeners = new Set<() => void>();
  const work = { list: null as AbortController | null, archived: null as AbortController | null, search: null as AbortController | null, scopes: null as AbortController | null };
  const publish = (next: Partial<CatalogSnapshot>) => {
    snapshot = { ...snapshot, ...next };
    for (const listener of [...listeners]) listener();
  };
  const restart = (key: keyof typeof work) => {
    work[key]?.abort();
    return work[key] = new AbortController();
  };

  async function page(query: string, before: string | null, limit: number, signal: AbortSignal, archived: boolean) {
    const params = new URLSearchParams({ limit: String(limit) });
    if (archived) params.set("archived", "1");
    if (query) params.set("q", query);
    if (before) params.set("before", before);
    const response = await fetcher(`/api/chats?${params}`, { cache: "no-store", signal });
    if (!response.ok) throw new Error(`could not load chats (${response.status})`);
    const body = await response.json() as { chats: ApiChat[]; next: string | null };
    signal.throwIfAborted();
    return body;
  }

  // shortcut: walks every list_sessions page on each read; add a by-id read to zeta if homes grow past a few hundred sessions.
  async function readScopes(client: ZetaClient) {
    const signal = restart("scopes").signal;
    const paged = supportsFeature(client, "list_sessions_paging");
    const scopes = new Map<string, ChatScope>();
    let offset = 0;
    try {
      for (;;) {
        const v = await client.request("list_sessions", paged ? { offset, limit: 50 } : {}, { signal, timeoutMs: 12_000 });
        if (!isObject(v) || !Array.isArray(v.sessions)) throw new Error("zeta returned an invalid response");
        for (const row of v.sessions) {
          const scope = sessionScope(row);
          if (scope) scopes.set(...scope);
        }
        if (!paged || v.next_offset == null) break;
        if (typeof v.next_offset !== "number" || v.next_offset <= offset) throw new Error("zeta returned an invalid response");
        offset = v.next_offset;
      }
    } catch {
      // keep the last scopes: a failed read must not grey usable rows, and unknown already reads as usable
      return;
    }
    if (!signal.aborted) publish({ scopes });
  }

  async function load(key: "list" | "archived" | "search", query: string, more: boolean) {
    const current = snapshot[key];
    const signal = restart(key).signal;
    const before = more ? current.next : null;
    const set = (next: Partial<ChatList>) => publish({ [key]: { ...snapshot[key], ...next } });
    set(more ? { more: "loading" } : { phase: "loading", more: "idle", ...(key === "search" ? { query, chats: [], next: null } : {}) });
    try {
      const result = await page(query, before, key === "search" ? SEARCH_PAGE : LIST_PAGE, signal, key === "archived");
      set({ phase: "ready", more: "idle", next: result.next, chats: more ? [...snapshot[key].chats, ...result.chats] : result.chats });
    } catch {
      if (!signal.aborted) set(more ? { more: "error" } : { phase: "error" });
    }
  }

  function reload() {
    void load("list", "", false);
    void load("archived", "", false);
    if (connection?.client) void readScopes(connection.client);
  }

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getSnapshot: () => snapshot,
    /** Reads the first list page again, and zeta's scopes when connected. */
    reload,
    more(key: "list" | "archived") {
      if (snapshot[key].next && snapshot[key].more !== "loading") void load(key, "", true);
    },
    /** The palette's server-side title search; an empty query clears it. */
    search(query: string) {
      if (!query) {
        work.search?.abort();
        if (snapshot.search.query) publish({ search: { ...empty, query: "" } });
      } else if (query !== snapshot.search.query || snapshot.search.phase === "error") void load("search", query, false);
    },
    /** Loads the list, follows the connection's client for scopes, and returns the stop. */
    start() {
      let client: ZetaClient | null = null;
      const follow = () => {
        if (connection?.client === client) return;
        client = connection?.client ?? null;
        if (client) void readScopes(client);
      };
      const unsubscribe = connection?.subscribe(follow);
      void load("list", "", false);
      void load("archived", "", false);
      follow();
      return () => {
        unsubscribe?.();
        for (const controller of Object.values(work)) controller?.abort();
      };
    },
  };
}
export type ChatCatalogOwner = ReturnType<typeof createChatCatalogOwner>;
