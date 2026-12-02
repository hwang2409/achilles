import { useSyncExternalStore } from "react";
import { Button } from "../layout/Button";
import { archivedPages, pageDestination, type Destination } from "../layout/destinations";
import { RouteLink, type OpenDestination } from "../layout/RouteLink";
import { useShowMore } from "../layout/focus";
import type { PageCatalogOwner, PageList, PageRow } from "./pageCatalogOwner";

export const usePageCatalog = (owner: PageCatalogOwner) => useSyncExternalStore(owner.subscribe, owner.getSnapshot);
export const pageRowDestination = (row: PageRow) => pageDestination(row.id, row.title);
/** "3 archived", "100+ archived"; null hides the row while none are known. */
export const archivedCount = (count: number, more: string | null) => count ? `${count}${more ? "+" : ""} archived` : null;

/** The Pages group's rows: live, paged, with a state word or a twin's route at the row end, then the way to archived pages. */
export function PageTree({ list, rows, archived, active, open, more, reload, hidden }: {
  list: PageList; rows: PageRow[]; archived: PageList; active: Destination; open: OpenDestination;
  more: () => void; reload: () => void; hidden: boolean;
}) {
  const archivedLabel = archivedCount(archived.pages.length, archived.next);
  const showMore = useShowMore(rows.length, list.more, more);
  return <ul ref={showMore.list} id="sidebar-page" hidden={hidden} aria-label="Pages" aria-busy={list.phase === "loading"}>
    {rows.map((row) => {
      const item = pageRowDestination(row);
      return <li key={row.id}>
        <RouteLink item={item} open={open} className="row" title={row.twin ? `${row.title} (${row.twin})` : row.title} aria-current={item.path === active.path ? "page" : undefined}>
          <span className="t">{row.title}</span>{row.meta && <span className={row.attention ? "m attention" : "m"}>{row.meta}</span>}
        </RouteLink>
      </li>;
    })}
    {list.phase === "loading" && !rows.length && <li className="row tree-note" role="status">Loading pages…</li>}
    {list.phase === "ready" && !rows.length && <li className="row tree-note">No pages yet</li>}
    {list.phase === "error" && <li className="row tree-note" role="alert">
      <span className="t">Could not load pages</span><Button className="tree-action" onClick={reload}>Retry</Button>
    </li>}
    {list.phase === "ready" && list.next && <li>
      <Button className="row tree-more" onClick={showMore.more} aria-disabled={list.more === "loading"}>
        {list.more === "loading" ? "Loading more…" : list.more === "error" ? "Could not load more · Retry" : "Show more"}
      </Button>
    </li>}
    {archivedLabel && <li>
      <RouteLink item={archivedPages} open={open} className="row tree-more" aria-current={active.path === archivedPages.path ? "page" : undefined}>
        <span className="t">{archivedLabel}</span>
      </RouteLink>
    </li>}
  </ul>;
}
