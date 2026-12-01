import { useEffect, useMemo } from "react";
import type { ApiChat } from "../chat/chatCatalogOwner";
import { archivedPages, pageDestination, pageIdOf, type Destination } from "../layout/destinations";
import type { OpenDestination } from "../layout/RouteLink";
import { ArchivedPages } from "./ArchivedPages";
import type { BuiltPage } from "./buildActivity";
import { NewPage } from "./NewPage";
import { pageRows, type ApiPage, type PageCatalogOwner, type PageRow } from "./pageCatalogOwner";
import type { PageDetail, PageDetailOwner } from "./pageDetailOwner";
import { usePageCatalog } from "./PageTree";
import { PageView, usePageDetail } from "./PageView";
import type { PageChat } from "./PageWorkspace";

/** The main area for every tab that is not home, settings, or a chat: archived pages, one page, or the new-page draft. */
export function PageTab({ item, detail, catalog, open, close, replace, openBuilt, chat }: {
  item: Destination; detail: PageDetailOwner; catalog: PageCatalogOwner; open: OpenDestination; close: OpenDestination;
  replace: (from: Destination, to: Destination) => void; openBuilt: (page: BuiltPage) => void; chat: PageChat;
}) {
  if (item === archivedPages) return <ArchivedPages catalog={catalog} open={open} />;
  if (pageIdOf(item)) return <PageView item={item} detail={detail} catalog={catalog} open={open} close={close} chat={chat} />;
  return <NewPage item={item} chat={chat} close={close} replace={replace} open={openBuilt} />;
}

/** Current page titles by tab path: live and archived rows, then the open page's own detail. */
const pageTabTitles = (live: readonly PageRow[], archived: readonly ApiPage[], open: PageDetail | null) =>
  [...live, ...pageRows(archived), ...open ? [open] : []].map((page) => [pageDestination(page.id, page.title).path, page.title] as const);

/** Runs both page owners for the app: loads the lists, follows the active tab's page, and gives the shared rows and tab titles. */
export function usePages(catalog: PageCatalogOwner, detail: PageDetailOwner, active: Destination, chats: readonly ApiChat[]) {
  const lists = usePageCatalog(catalog);
  const { page } = usePageDetail(detail);
  useEffect(() => catalog.start(), [catalog]);
  useEffect(() => detail.stop, [detail]);
  useEffect(() => detail.select(pageIdOf(active)), [detail, active.path]);
  // the list and the open page's detail are two reads of one page: when their failing jobs differ, both read again
  const listed = lists.active.pages.find((item) => item.id === page?.id);
  useEffect(() => {
    if (page && listed && listed.failing_jobs !== page.failing_jobs) { catalog.reload(); detail.reload(); }
  }, [page?.failing_jobs, listed?.failing_jobs]);
  const rows = useMemo(() => pageRows(lists.active.pages, chats), [lists.active.pages, chats]);
  const titles = useMemo(() => pageTabTitles(rows, lists.archived.pages, page), [rows, lists.archived.pages, page]);
  return { lists, rows, titles, page };
}
