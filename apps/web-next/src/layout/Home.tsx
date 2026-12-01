import type { ReactNode } from "react";
import { Button } from "./Button";
import { newChat, newPage, pageDestination } from "./destinations";
import { RouteLink, type OpenDestination } from "./RouteLink";
import type { CatalogRow } from "../chat/chatCatalogOwner";
import { rowDestination } from "../chat/ChatTree";
import { pageTitle, type ApiPage } from "../pages/pageCatalogOwner";

/** Home: the three ways to start, then only what waits on you that achilles knows for sure (no guessed questions). */
export function Home({ open, showPalette, approvals, failing, notice }: {
  open: OpenDestination; showPalette: (event: { currentTarget: Element }) => void;
  approvals: readonly CatalogRow[]; failing: readonly ApiPage[]; notice: ReactNode;
}) {
  const count = approvals.length + failing.length;
  return <section className="empty"><div className="box">
    <h1>No chat open</h1>
    <RouteLink className="empty-action" item={newChat} open={open}>New chat</RouteLink>
    <RouteLink className="empty-action" item={newPage} open={open}>New page</RouteLink>
    <Button className="empty-action" onClick={showPalette}>Go to chat, page, or command<kbd>⌘K</kbd></Button>
    {notice}
    {count > 0 && <section className="waiting" aria-labelledby="waiting-title">
      <h2 id="waiting-title">Waiting on you<span className="n">{count}</span></h2>
      <ul>
        {approvals.map((row) => <li key={row.sessionId}><RouteLink className="wait" item={rowDestination(row)} open={open}>
          <span className="attention">approval</span><span className="t">{row.title}</span>{row.twin && <span className="m">{row.twin}</span>}
        </RouteLink></li>)}
        {failing.map((page) => <li key={page.id}><RouteLink className="wait" item={pageDestination(page.id, pageTitle(page))} open={open}>
          <span>failed</span><span className="t">{pageTitle(page)}</span><span className="m">{page.failing_jobs} failing {page.failing_jobs === 1 ? "job" : "jobs"}</span>
        </RouteLink></li>)}
      </ul>
    </section>}
  </div></section>;
}
