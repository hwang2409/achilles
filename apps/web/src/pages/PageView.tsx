import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Button } from "../layout/Button";
import { archivedPages, pageIdOf, type Destination } from "../layout/destinations";
import { ViewHeader } from "../layout/ViewHeader";
import { RouteLink, type OpenDestination } from "../layout/RouteLink";
import type { PageCatalogOwner } from "./pageCatalogOwner";
import type { PageDetailOwner } from "./pageDetailOwner";
import { PageWorkspace, type PageChat } from "./PageWorkspace";
import "./pages.css";

export const usePageDetail = (owner: PageDetailOwner) => useSyncExternalStore(owner.subscribe, owner.getSnapshot);
const day = new Intl.DateTimeFormat([], { month: "short", day: "numeric", year: "numeric" });
export const archivedOn = (iso: string) => Number.isNaN(Date.parse(iso)) ? "Archived" : `Archived ${day.format(new Date(iso))}`;

/** One restore at a time: which page or chat is restoring, and the last failure's words for it. */
export function useRestore(restore: (id: string) => Promise<unknown>) {
  const [state, setState] = useState<{ id: string; error: string | null } | null>(null);
  return {
    pending: (id: string) => state?.id === id && state.error === null,
    error: (id: string) => state?.id === id ? state.error : null,
    /** resolves true once the row is restored and the lists reload */
    async run(id: string) {
      if (state && state.error === null) return false;
      setState({ id, error: null });
      try {
        await restore(id);
        setState(null);
        return true;
      } catch (error) {
        setState({ id, error: error instanceof Error ? error.message : "Could not restore. Try again." });
        return false;
      }
    },
  };
}

/** A page tab: its live workspace, or why it cannot show (loading, missing, archived, failed to load). */
export function PageView({ item, detail, catalog, open, close, chat }: {
  item: Destination; detail: PageDetailOwner; catalog: PageCatalogOwner; open: OpenDestination; close: OpenDestination; chat: PageChat;
}) {
  const snapshot = usePageDetail(detail);
  const restore = useRestore(catalog.restore);
  // after a restore the Restore button goes away: focus moves to the page instead of the body
  const [restored, setRestored] = useState(false);
  const title = useRef<HTMLElement>(null);
  const current = snapshot.id === pageIdOf(item) ? snapshot : { phase: "loading" as const, page: null };
  const page = current.page;
  // archived from its menu, the workspace and its panel leave: focus moves to the archived notice, not the body
  const archivedTitle = useRef<HTMLHeadingElement>(null);
  const wasLive = useRef<string | null>(null);
  useEffect(() => {
    if (page?.archived_at && wasLive.current === page.id && document.activeElement === document.body) archivedTitle.current?.focus();
    wasLive.current = page && !page.archived_at ? page.id : null;
  }, [page?.id, page?.archived_at]);
  useEffect(() => {
    if (!restored || !title.current) return;
    title.current.focus();
    setRestored(false);
  }, [restored, page]);

  if (!page) {
    const state = current.phase === "missing"
      ? <><h1>This page does not exist</h1><p>The link may be wrong, or the page was removed.</p>
        <Button className="empty-action" onClick={() => close(item)}>Close tab</Button>
        <RouteLink className="empty-action" item={archivedPages} open={open}>Archived pages</RouteLink></>
      : current.phase === "error"
        ? <><h1 role="alert">Could not load this page</h1><Button className="empty-action" onClick={detail.reload}>Retry</Button></>
        : <h1 role="status">Loading page…</h1>;
    return <><ViewHeader title={item.title} /><section className="empty page-state" aria-busy={current.phase === "loading"}><div className="box">{state}</div></section></>;
  }

  const pending = restore.pending(page.id);
  const failed = restore.error(page.id);

  if (!page.archived_at) return <PageWorkspace ref={title} item={item} page={page} phase={current.phase} detail={detail} catalog={catalog} chat={chat} close={close} />;
  return <>
    <ViewHeader title={page.title} detail={page.code ? `Revision ${page.code.version}` : undefined} />
    <section className="empty page-state"><div className="box">
      <h1 ref={archivedTitle} tabIndex={-1}>This page is archived</h1>
      <p>{archivedOn(page.archived_at)}. Its records and versions are kept.</p>
      <Button className="empty-action" aria-disabled={pending} onClick={() => void restore.run(page.id).then((done) => {
        if (!done) return;
        setRestored(true);
        detail.reload();
      })}>{pending ? "Restoring…" : "Restore page"}</Button>
      <RouteLink className="empty-action" item={archivedPages} open={open}>Archived pages</RouteLink>
      {failed && <p role="alert">{failed}</p>}
    </div></section>
  </>;
}
