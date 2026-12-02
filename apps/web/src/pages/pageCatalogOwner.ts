import type { ApiChat } from "../chat/chatCatalogOwner";

/** One `/api/pages` row: home first, then newest created. */
export type ApiPage = {
  id: string;
  route: string;
  title: string;
  updated_at: string;
  archived_at: string | null;
  failing_jobs: number;
};
export type PageList = {
  phase: "loading" | "ready" | "error";
  pages: ApiPage[];
  next: string | null;
  more: "idle" | "loading" | "error";
};
export type PageCatalogSnapshot = { active: PageList; archived: PageList };
export type PageRow = {
  id: string;
  title: string;
  /** the row's state word ("approval", "N failing", "building"), else what tells a twin apart */
  meta: string | null;
  attention: boolean;
  /** set only for pages that share a title in one list: the page's route, which is unique */
  twin: string | null;
};

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
/** One page row, read defensively: a row without an id, route, and title is dropped, not shown half-made. */
export function parsePage(v: unknown): ApiPage | null {
  if (!isObject(v) || typeof v.id !== "string" || !v.id || typeof v.route !== "string" || typeof v.title !== "string") return null;
  return {
    id: v.id, route: v.route, title: v.title,
    updated_at: typeof v.updated_at === "string" ? v.updated_at : "",
    archived_at: typeof v.archived_at === "string" ? v.archived_at : null,
    failing_jobs: typeof v.failing_jobs === "number" && v.failing_jobs > 0 ? Math.floor(v.failing_jobs) : 0,
  };
}

// the seeded home page is titled `home`; it reads `Home` (display only: its id and route stay `home`)
export const pageTitle = (page: { id: string; title: string }) =>
  page.id === "home" && page.title === "home" ? "Home" : page.title.trim() || "Untitled page";
type PageChat = Pick<ApiChat, "page_id" | "purpose" | "last_state">;

/**
 * The row model the sidebar and the palette share: order and keys are the server's.
 * `chats` are the loaded chat rows: a page's own chat waiting for approval or running marks the page.
 */
export function pageRows(pages: readonly ApiPage[], chats: readonly PageChat[] = []): PageRow[] {
  const seen = new Set<string>();
  const unique = pages.filter((page) => !seen.has(page.id) && seen.add(page.id));
  const counts = new Map<string, number>();
  for (const page of unique) counts.set(pageTitle(page).toLowerCase(), (counts.get(pageTitle(page).toLowerCase()) ?? 0) + 1);
  // home holds every plain chat and every page build, so its chats say nothing about the home page itself
  const own = (page: ApiPage, state: string) => page.id !== "home" && chats.some((chat) => chat.page_id === page.id && chat.purpose === "chat" && chat.last_state === state);
  return unique.map((page) => {
    const twin = (counts.get(pageTitle(page).toLowerCase()) ?? 0) > 1 ? page.route : null;
    const approval = own(page, "approval");
    const state = approval ? "approval" : page.failing_jobs ? `${page.failing_jobs} failing` : own(page, "running") ? "building" : null;
    return { id: page.id, title: pageTitle(page), meta: state ?? twin, attention: approval, twin };
  });
}

/** The callable part of `fetch` the page owners use, so a test fake needs no static members. */
export type Fetcher = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
type Options = { fetcher?: Fetcher };
const PAGE_SIZE = 100;
const loading: PageList = { phase: "loading", pages: [], next: null, more: "idle" };

/** One `/api/pages` read: the parsed rows and the next cursor; throws on a failed or malformed answer. */
async function readPages(fetcher: Fetcher, archived: boolean, before: string | null, signal: AbortSignal, query = "") {
  const params = new URLSearchParams({ limit: String(PAGE_SIZE), archived: archived ? "1" : "0" });
  if (before) params.set("before", before);
  if (query) params.set("q", query);
  const response = await fetcher(`/api/pages?${params}`, { cache: "no-store", signal });
  if (!response.ok) throw new Error(`could not load pages (${response.status})`);
  const body: unknown = await response.json();
  signal.throwIfAborted();
  if (!isObject(body) || !Array.isArray(body.pages)) throw new Error("invalid page list");
  return {
    pages: body.pages.map(parsePage).filter((page): page is ApiPage => page !== null),
    next: typeof body.next === "string" && body.next ? body.next : null,
  };
}

/** Owns the live and archived page lists, their paging, and the writes that move pages between them. No DOM. */
export function createPageCatalogOwner({ fetcher = fetch }: Options = {}) {
  let snapshot: PageCatalogSnapshot = { active: loading, archived: loading };
  const listeners = new Set<() => void>();
  const work: Record<keyof PageCatalogSnapshot, AbortController | null> = { active: null, archived: null };
  // a list being read again from the top; "Show more" waits for it, so it never appends to rows about to be replaced
  const reloading = new Set<keyof PageCatalogSnapshot>();
  const publish = (next: Partial<PageCatalogSnapshot>) => {
    snapshot = { ...snapshot, ...next };
    for (const listener of [...listeners]) listener();
  };

  async function load(key: keyof PageCatalogSnapshot, more: boolean) {
    work[key]?.abort();
    const signal = (work[key] = new AbortController()).signal;
    const before = more ? snapshot[key].next : null;
    const set = (next: Partial<PageList>) => publish({ [key]: { ...snapshot[key], ...next } });
    if (!more) reloading.add(key);
    // a reload keeps the rows on screen until the new page arrives, so focus and scroll do not jump
    set(more ? { more: "loading" } : { phase: snapshot[key].phase === "ready" ? "ready" : "loading", more: "idle" });
    try {
      let { pages, next } = await readPages(fetcher, key === "archived", before, signal);
      // a reload walks on until it covers every row the user had loaded, so "Show more" survives a rename or archive
      while (!more && next && pages.length < snapshot[key].pages.length) {
        const page = await readPages(fetcher, key === "archived", next, signal);
        pages = [...pages, ...page.pages];
        next = page.next;
      }
      set({ phase: "ready", more: "idle", next, pages: more ? [...snapshot[key].pages, ...pages] : pages });
    } catch {
      if (!signal.aborted) set(more ? { more: "error" } : { phase: "error" });
    } finally {
      if (!more && work[key]?.signal === signal) reloading.delete(key);
    }
  }

  // PATCH /api/pages/{id}: the one write for rename, archive, and restore; null when achilles is not reachable
  const patch = (id: string, change: object) => fetcher(`/api/pages/${encodeURIComponent(id)}`, {
    method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(change),
  }).catch(() => null);
  const reload = () => {
    void load("active", false);
    void load("archived", false);
  };

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getSnapshot: () => snapshot,
    /** Reads both lists again, as many rows as each had loaded. */
    reload,
    more(key: keyof PageCatalogSnapshot) {
      if (snapshot[key].next && snapshot[key].more !== "loading" && !reloading.has(key)) void load(key, true);
    },
    /** Un-archives one page, then reloads both lists; rejects with a readable message. */
    async restore(id: string) {
      const response = await patch(id, { archived: false });
      if (!response?.ok) throw new Error(response?.status === 404 ? "This page no longer exists." : "Could not restore this page. Try again.");
      reload();
    },
    /** Renames or archives one page, then reloads both lists; rejects with the server's reason. */
    async update(id: string, change: { title: string } | { archived: true }) {
      const response = await patch(id, change);
      if (!response) throw new Error("Could not reach achilles. Try again.");
      if (!response.ok) throw new Error((await response.text().catch(() => "")) || `The page did not change (${response.status}).`);
      reload();
    },
    /** The first live pages whose title contains `query`, read from the server; throws on failure or abort. */
    search: async (query: string, signal: AbortSignal) => (await readPages(fetcher, false, null, signal, query)).pages,
    /** Loads both lists and returns the stop. */
    start() {
      reload();
      return () => { for (const controller of Object.values(work)) controller?.abort(); };
    },
  };
}
export type PageCatalogOwner = ReturnType<typeof createPageCatalogOwner>;
