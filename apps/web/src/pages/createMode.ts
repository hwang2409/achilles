import type { Fetcher } from "./pageCatalogOwner";
import { parseDetail } from "./pageDetailOwner";

/** A page's create mode is a persistent setting the user controls: while it is on, the page's chats can create pages and tools. */
export type CreateModeSnapshot = {
  pageId: string | null;
  title: string;
  /** null until the page's setting is read */
  on: boolean | null;
  pending: boolean;
  /** the last failed change; the toggle retries it */
  error: string | null;
};

// every owner hears a change made anywhere in this tab (a New page send turns home's create mode on)
const changes = new Set<(pageId: string, on: boolean) => void>();

/** Writes the setting; it stays as written until the user changes it. */
export async function setCreateMode(pageId: string, enabled: boolean, request: Fetcher = fetch) {
  const response = await request(`/api/pages/${encodeURIComponent(pageId)}/create-mode`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled }) });
  if (!response.ok) throw new Error(`Could not turn ${enabled ? "on" : "off"} create mode (${response.status}).`);
  for (const change of [...changes]) change(pageId, enabled);
}

/** Owns the create mode of one page at a time (the active page, or home): its state, and the toggle. No DOM. */
export function createCreateModeOwner({ fetcher = fetch }: { fetcher?: Fetcher } = {}) {
  let snapshot: CreateModeSnapshot = { pageId: null, title: "", on: null, pending: false, error: null };
  const listeners = new Set<() => void>();
  const publish = (next: Partial<CreateModeSnapshot>) => {
    snapshot = { ...snapshot, ...next };
    for (const listener of [...listeners]) listener();
  };
  changes.add((pageId, on) => { if (pageId === snapshot.pageId) publish({ on }); });

  async function read(pageId: string) {
    try {
      const response = await fetcher(`/api/pages/${encodeURIComponent(pageId)}`, { cache: "no-store" });
      const page = response.ok ? parseDetail(await response.json()) : null;
      if (page && pageId === snapshot.pageId && !snapshot.pending) publish({ title: page.title, on: page.create_mode });
    } catch { /* the setting stays unknown; the next select or reload reads it again */ }
  }

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getSnapshot: () => snapshot,
    select(pageId: string) {
      if (pageId === snapshot.pageId) return;
      publish({ pageId, title: "", on: null, pending: false, error: null });
      void read(pageId);
    },
    reload() { if (snapshot.pageId) void read(snapshot.pageId); },
    /** Turns the shown setting the other way; after a failure it tries the same change again. */
    async toggle() {
      const { pageId, on, pending } = snapshot;
      if (!pageId || on === null || pending) return;
      publish({ pending: true, error: null });
      try {
        await setCreateMode(pageId, !on, fetcher);
        if (pageId === snapshot.pageId) publish({ pending: false });
      } catch (error) {
        if (pageId === snapshot.pageId) publish({ pending: false, error: error instanceof Error ? error.message : String(error) });
      }
    },
  };
}
export type CreateModeOwner = ReturnType<typeof createCreateModeOwner>;
/** The app's one create mode owner: App points it at the active page, and a build receipt shows and toggles it. */
export const createMode = createCreateModeOwner({ fetcher: (input, init) => fetch(input, init) });
