import { useRef } from "react";
import { Button } from "../layout/Button";
import { ViewHeader } from "../layout/Placeholders";
import { RouteLink, type OpenDestination } from "../layout/RouteLink";
import { pageRows, type PageCatalogOwner } from "./pageCatalogOwner";
import { pageRowDestination, usePageCatalog } from "./PageTree";
import { archivedOn, useRestore } from "./PageView";

/** Where archived pages are found and restored; a restored page goes back to the Pages list. */
export function ArchivedPages({ catalog, open }: { catalog: PageCatalogOwner; open: OpenDestination }) {
  const { archived } = usePageCatalog(catalog);
  const restore = useRestore(catalog);
  const heading = useRef<HTMLHeadingElement>(null);
  const rows = pageRows(archived.pages);
  const when = new Map(archived.pages.map((page) => [page.id, page.archived_at]));

  return <>
    <ViewHeader title="Archived pages" />
    <div className="pg archive">
      <h2 ref={heading} tabIndex={-1}>Archived pages</h2>
      <p>Archive hides a page from Pages and search. Its records and versions are kept.</p>
      {archived.phase === "loading" && !rows.length && <p role="status">Loading archived pages…</p>}
      {archived.phase === "ready" && !rows.length && <p>No archived pages.</p>}
      {archived.phase === "error" && <p role="alert">Could not load archived pages. <Button className="tree-action" onClick={catalog.reload}>Retry</Button></p>}
      {rows.length > 0 && <ul aria-label="Archived pages">
        {rows.map((row) => {
          const pending = restore.pending(row.id);
          const error = restore.error(row.id);
          return <li className="archive-row" key={row.id}>
            <RouteLink item={pageRowDestination(row)} open={open} title={row.twin ? `${row.title} (${row.twin})` : row.title}>
              <span className="t">{row.title}</span>
              <span className="m">{[row.twin, archivedOn(when.get(row.id) ?? "")].filter(Boolean).join(" · ")}</span>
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
      {archived.phase === "ready" && archived.next && <Button className="btn archive-more" aria-disabled={archived.more === "loading"} onClick={() => catalog.more("archived")}>
        {archived.more === "loading" ? "Loading more…" : archived.more === "error" ? "Could not load more · Retry" : "Show more"}
      </Button>}
    </div>
  </>;
}
