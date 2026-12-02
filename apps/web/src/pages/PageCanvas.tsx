import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { ActiveChatSnapshot } from "../chat/activeChatOwner";
import { shellFetch } from "../shell";
import type { PageDetail, PageDetailOwner } from "./pageDetailOwner";
import { PageFrameState } from "./PageFrameState";

const noSubscribe = () => () => {};
/** What the page's chat has done that can publish a revision: its turn state and how many tools finished. */
function progress(store: Extract<ActiveChatSnapshot, { phase: "ready" }>["store"] | null) {
  if (!store) return "";
  const state = store.getState();
  const tools = state.outline.filter(({ id, kind }) => {
    const item = kind === "tool" ? store.getItem(id) : undefined;
    return item?.type === "tool" && !item.active;
  }).length;
  return `${state.turn}:${state.turns.length}:${tools}`;
}

/** The host-only page credential the frame bridge and page-bearer reads send; the frame itself never sees it. */
export function useCredential(pageId: string, attempt: number) {
  const [read, setRead] = useState<{ key: string; credential: string | null }>({ key: "", credential: null });
  const key = `${pageId}:${attempt}`;
  useEffect(() => {
    const work = new AbortController();
    shellFetch(`/api/pages/${encodeURIComponent(pageId)}/credential`, { cache: "no-store", signal: work.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(`could not load page credential (${response.status})`);
        const { credential } = await response.json() as { credential?: unknown };
        if (typeof credential !== "string" || !credential) throw new Error("malformed page credential");
        setRead({ key, credential });
      })
      .catch(() => { if (!work.signal.aborted) setRead({ key, credential: null }); });
    return () => work.abort();
  }, [key]);
  return read.key === key ? read.credential === null ? "error" as const : read.credential : "loading" as const;
}

/**
 * Whether the page's chat is building now. Each finished tool or turn of this page's own chat may have published a
 * revision, so the page detail is read again (the frame stays until the revision changes).
 */
export function usePageBuilding(snapshot: ActiveChatSnapshot, pageId: string, detail: PageDetailOwner) {
  // the page's chat store, only while it is this page's chat
  const store = snapshot.phase === "ready" && snapshot.pageId === pageId ? snapshot.store : null;
  const done = useSyncExternalStore(store?.subscribe ?? noSubscribe, () => progress(store));
  const seen = useRef(done);
  useEffect(() => {
    if (seen.current === done) return;
    // the first read of a store is not news; a changed one reads the page again
    const first = seen.current === "";
    seen.current = done;
    if (!first) detail.reload();
  }, [done]);
  return done.startsWith("running:");
}

/** The page's frame at its active revision, with the credential it needs; reload reads both again. */
export function PageCanvas({ page, detail }: { page: PageDetail; detail: PageDetailOwner }) {
  const [attempt, setAttempt] = useState(0);
  const credential = useCredential(page.id, attempt);
  const reload = () => { setAttempt((value) => value + 1); detail.reload(); };
  const frame = !page.code ? { status: "missing" as const, onReload: reload }
    : credential === "loading" ? { status: "loading" as const }
    : credential === "error" ? { status: "error" as const, onReload: reload }
    : { status: "ready" as const, onReload: reload, frame: { pageId: page.id, credential, revision: page.code.version } };
  return <>
    <PageFrameState key={attempt} {...frame} />
    {!page.code && page.old_layout_path && <p className="page-frame-notice quiet">The old layout of this page is saved in {page.old_layout_path}.</p>}
  </>;
}
