import type { ServerReach } from "../layout/serverReach";
import { pageTitle, type Fetcher } from "./pageCatalogOwner";

/** `/api/pages/{id}`: what the page workspace, its actions, and health read about one page. */
export type PageDetail = {
  id: string;
  route: string;
  title: string;
  zeta_session_id: string | null;
  archived_at: string | null;
  create_mode: boolean;
  failing_jobs: number;
  approval_mode: string | null;
  workspace: string | null;
  /** the active code revision; null for home or a page that was never built */
  code: { version: number; digest: string } | null;
  /** where the old block layout of a migrated page is saved; null when there is none */
  old_layout_path: string | null;
};
export type PageDetailSnapshot = {
  id: string | null;
  phase: "idle" | "loading" | "ready" | "missing" | "error";
  /** the last read of this id; kept while it reloads */
  page: PageDetail | null;
};

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown) => typeof v === "string" ? v : null;
export function parseDetail(v: unknown): PageDetail | null {
  if (!isObject(v) || typeof v.id !== "string" || typeof v.route !== "string" || typeof v.title !== "string") return null;
  const code = isObject(v.code) && typeof v.code.version === "number" && typeof v.code.digest === "string" ? { version: v.code.version, digest: v.code.digest } : null;
  return {
    id: v.id, route: v.route, title: pageTitle({ id: v.id, title: v.title }),
    zeta_session_id: text(v.zeta_session_id), archived_at: text(v.archived_at), create_mode: v.create_mode === true,
    failing_jobs: typeof v.failing_jobs === "number" && v.failing_jobs > 0 ? Math.floor(v.failing_jobs) : 0,
    approval_mode: text(v.approval_mode), workspace: text(v.workspace), code, old_layout_path: text(v.old_layout_path),
  };
}

/**
 * Owns the open page's detail: one id at a time, and a late answer for an earlier id is dropped. A failed read
 * reads again once when `reach` says the server answers again. No DOM.
 */
export function createPageDetailOwner({ fetcher = fetch, reach }: { fetcher?: Fetcher; reach?: ServerReach } = {}) {
  let snapshot: PageDetailSnapshot = { id: null, phase: "idle", page: null };
  let work: AbortController | null = null;
  let unwatch: (() => void) | null = null;
  const listeners = new Set<() => void>();
  const publish = (next: PageDetailSnapshot) => {
    snapshot = next;
    if (next.phase === "error" && reach) unwatch ??= reach.subscribe(() => { if (reach.getSnapshot() && snapshot.id) void load(snapshot.id); });
    else { unwatch?.(); unwatch = null; }
    for (const listener of [...listeners]) listener();
  };

  async function load(id: string) {
    work?.abort();
    const signal = (work = new AbortController()).signal;
    publish({ id, phase: "loading", page: snapshot.id === id ? snapshot.page : null });
    try {
      const response = await fetcher(`/api/pages/${encodeURIComponent(id)}`, { cache: "no-store", signal });
      signal.throwIfAborted();
      if (response.status === 404) return publish({ id, phase: "missing", page: null });
      if (!response.ok) throw new Error(`could not load page (${response.status})`);
      const page = parseDetail(await response.json());
      signal.throwIfAborted();
      // the route lookup runs before the id lookup: an answer for another page is not this page
      publish(page && page.id === id ? { id, phase: "ready", page } : { id, phase: "error", page: snapshot.page });
    } catch {
      if (!signal.aborted) publish({ id, phase: "error", page: snapshot.page });
    }
  }

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getSnapshot: () => snapshot,
    /** Follows the open page; null when no page tab is active. Selecting the same id does not read again. */
    select(id: string | null) {
      if (id === snapshot.id) return;
      if (id) return void load(id);
      work?.abort();
      publish({ id: null, phase: "idle", page: null });
    },
    reload() {
      if (snapshot.id) void load(snapshot.id);
    },
    stop() {
      work?.abort();
      unwatch?.();
      unwatch = null;
    },
  };
}
export type PageDetailOwner = ReturnType<typeof createPageDetailOwner>;
