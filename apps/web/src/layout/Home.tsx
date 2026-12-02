import type { ReactNode } from "react";
import { Button } from "./Button";
import { chatDestination, newChat, newPage, pageDestination, type Destination } from "./destinations";
import { RouteLink, type OpenDestination } from "./RouteLink";
import type { LastTabs } from "./useWorkspace";
import type { CatalogRow, ChatList } from "../chat/chatCatalogOwner";
import { rowDestination } from "../chat/ChatTree";
import { pageTitle, type ApiPage, type PageList } from "../pages/pageCatalogOwner";

/**
 * The offered tabs that still open to something, once both catalogs are read: a chat or page that is gone, archived, or
 * another project's is left out. One past the loaded rows may still exist, so it stays and opens to its normal state.
 */
export function reopenable(last: LastTabs | null, chats: { list: ChatList; rows: readonly CatalogRow[] }, pages: { active: PageList; archived: PageList }) {
  if (!last || [chats.list, pages.active, pages.archived].some((list) => list.phase !== "ready")) return null;
  const kept = last.tabs.flatMap((tab, index) => {
    let item: Destination | null;
    if (tab.kind === "chat") {
      const row = chats.rows.find((each) => each.sessionId === tab.id);
      item = row ? row.usable ? rowDestination(row) : null : chats.list.next ? chatDestination(tab.id, "Chat") : null;
    } else {
      const page = pages.active.pages.find((each) => each.id === tab.id);
      item = page ? pageDestination(page.id, pageTitle(page))
        : pages.active.next && !pages.archived.pages.some((each) => each.id === tab.id) ? pageDestination(tab.id, "Page") : null;
    }
    return item ? [{ item, active: index === last.active }] : [];
  });
  if (!kept.length) return null;
  return { tabs: kept.map(({ item }) => item), active: (kept.find(({ active }) => active) ?? kept.at(-1)!).item };
}

/** Home: the three ways to start, then only what waits on you that achilles knows for sure (no guessed questions). */
export function Home({ open, showPalette, approvals, failing, notice, reopen }: {
  open: OpenDestination; showPalette: (event: { currentTarget: Element }) => void;
  approvals: readonly CatalogRow[]; failing: readonly ApiPage[]; notice: ReactNode;
  reopen: { count: number; run: () => void } | null;
}) {
  const count = approvals.length + failing.length;
  return <section className="empty"><div className="box">
    <h1>New tab</h1>
    <RouteLink className="empty-action" item={newChat} open={open}>New chat</RouteLink>
    <RouteLink className="empty-action" item={newPage} open={open}>New page</RouteLink>
    <Button className="empty-action" onClick={showPalette}>Go to chat, page, or command<kbd>⌘K</kbd></Button>
    {reopen && <Button className="empty-action" onClick={reopen.run}>Reopen {reopen.count} {reopen.count === 1 ? "tab" : "tabs"} from last time</Button>}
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
