import { useRef } from "react";
import { Button } from "../layout/Button";
import type { Destination } from "../layout/destinations";
import { ViewHeader } from "../layout/ViewHeader";
import { RouteLink, type OpenDestination } from "../layout/RouteLink";
import { pageRows, type PageCatalogOwner } from "./pageCatalogOwner";
import { pageRowDestination, usePageCatalog } from "./PageTree";
import { archivedOn, useRestore } from "./PageView";

export type ArchivedRow = { id: string; title: string; label: string; meta: string; item: Destination; attention?: boolean };
type Paged = { phase: "loading" | "ready" | "error"; next: string | null; more: "idle" | "loading" | "error" };

/** Where archived pages or chats are found and restored; a restored row goes back to its sidebar list. */
export function ArchivedList({ title, blurb, noun, list, rows, restore: write, reload, more, open }: {
  title: string; blurb: string; noun: "pages" | "chats"; list: Paged; rows: ArchivedRow[];
  restore: (id: string) => Promise<unknown>; reload: () => void; more: () => void; open: OpenDestination;
}) {
  const restore = useRestore(write);
  const heading = useRef<HTMLHeadingElement>(null);

  return <>
    <ViewHeader />
    <div className="pg archive">
      <h2 ref={heading} tabIndex={-1}>{title}</h2>
      <p>{blurb}</p>
      {list.phase === "loading" && !rows.length && <p role="status">Loading archived {noun}…</p>}
      {list.phase === "ready" && !rows.length && <p>No archived {noun}.</p>}
      {list.phase === "error" && <p role="alert">Could not load archived {noun}. <Button className="tree-action" onClick={reload}>Retry</Button></p>}
      {rows.length > 0 && <ul aria-label={title}>
        {rows.map((row) => {
          const pending = restore.pending(row.id);
          const error = restore.error(row.id);
          return <li className="archive-row" key={row.id}>
            <RouteLink item={row.item} open={open} title={row.label}>
              <span className="t">{row.title}</span>
              <span className={row.attention ? "m attention" : "m"}>{row.meta}</span>
            </RouteLink>
            <Button className="btn" aria-label={`Restore ${row.title}`} aria-disabled={pending} onClick={(event) => {
              // the row leaves this list once restored: focus moves to its neighbour, or to the heading
              const item = event.currentTarget.closest("li");
              const neighbour = item?.nextElementSibling ?? item?.previousElementSibling;
              void restore.run(row.id).then((done) => {
                if (done) (neighbour?.querySelector<HTMLElement>(".btn") ?? heading.current)?.focus();
              });
            }}>{pending ? "Restoring…" : "Restore"}</Button>
            {error && <p role="alert">{error}</p>}
          </li>;
        })}
      </ul>}
      {list.phase === "ready" && list.next && <Button className="btn archive-more" aria-disabled={list.more === "loading"} onClick={more}>
        {list.more === "loading" ? "Loading more…" : list.more === "error" ? "Could not load more · Retry" : "Show more"}
      </Button>}
    </div>
  </>;
}

export function ArchivedPages({ catalog, open }: { catalog: PageCatalogOwner; open: OpenDestination }) {
  const { archived } = usePageCatalog(catalog);
  const when = new Map(archived.pages.map((page) => [page.id, page.archived_at]));
  const rows = pageRows(archived.pages).map((row) => ({
    id: row.id, title: row.title, label: row.twin ? `${row.title} (${row.twin})` : row.title, item: pageRowDestination(row),
    meta: [row.twin, archivedOn(when.get(row.id) ?? "")].filter(Boolean).join(" · "),
  }));
  return <ArchivedList title="Archived pages" blurb="Archive hides a page from Pages and search. Its records and versions are kept." noun="pages"
    list={archived} rows={rows} restore={catalog.restore} reload={catalog.reload} more={() => catalog.more("archived")} open={open} />;
}
