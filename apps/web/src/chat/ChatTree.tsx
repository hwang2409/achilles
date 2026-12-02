import { useSyncExternalStore } from "react";
import { Button } from "../layout/Button";
import { archivedChats, chatDestination, type Destination } from "../layout/destinations";
import { RouteLink, type OpenDestination } from "../layout/RouteLink";
import { useShowMore } from "../layout/focus";
import { archivedCount } from "../pages/PageTree";
import type { CatalogRow, ChatCatalogOwner, ChatList } from "./chatCatalogOwner";

export const useChatCatalog = (owner: ChatCatalogOwner) => useSyncExternalStore(owner.subscribe, owner.getSnapshot);

export const rowDestination = (row: CatalogRow) => chatDestination(row.sessionId, row.title);

/** The Chats group's rows: live, paged, with other-project chats greyed and noted instead of opened, then the way to archived chats. */
export function ChatTree({ list, rows, archived, active, open, more, reload, hidden }: {
  list: ChatList; rows: CatalogRow[]; archived: ChatList; active: Destination; open: OpenDestination;
  more: () => void; reload: () => void; hidden: boolean;
}) {
  const showMore = useShowMore(rows.length, list.more, more);
  const archivedLabel = archivedCount(archived.chats.length, archived.next);
  return <ul ref={showMore.list} id="sidebar-chat" hidden={hidden} aria-label="Chats" aria-busy={list.phase === "loading"}>
    {rows.map((row) => {
      const item = rowDestination(row);
      const meta = <span className={row.attention ? "m attention" : "m"}>{row.meta}</span>;
      const label = row.twin ? `${row.title} (${row.twin})` : row.title;
      if (row.usable) {
        return <li key={row.sessionId}>
          <RouteLink item={item} open={open} className="row" title={label}
            aria-label={row.twin && row.twin !== row.meta ? `${row.title} ${row.meta} (${row.twin})` : undefined} aria-current={item.path === active.path ? "page" : undefined}>
            <span className="t">{row.title}</span>{meta}
          </RouteLink>
        </li>;
      }
      const note = `chat-note-${row.sessionId}`;
      return <li key={row.sessionId}>
        <Button className="row" aria-disabled="true" aria-describedby={note} title={label} aria-label={row.twin ? label : undefined}>
          <span className="t">{row.title}</span>
        </Button>
        <p className="row-note" id={note}>{row.meta}</p>
      </li>;
    })}
    {list.phase === "loading" && !rows.length && <li className="row tree-note" role="status">Loading chats…</li>}
    {list.phase === "ready" && !rows.length && <li className="row tree-note">No chats yet</li>}
    {list.phase === "error" && <li className="row tree-note" role="alert">
      <span className="t">Could not load chats</span><Button className="tree-action" onClick={reload}>Retry</Button>
    </li>}
    {list.phase === "ready" && list.next && <li>
      <Button className="row tree-more" onClick={showMore.more} aria-disabled={list.more === "loading"}>
        {list.more === "loading" ? "Loading more…" : list.more === "error" ? "Could not load more · Retry" : "Show more"}
      </Button>
    </li>}
    {archivedLabel && <li>
      <RouteLink item={archivedChats} open={open} className="row tree-more" aria-current={active.path === archivedChats.path ? "page" : undefined}>
        <span className="t">{archivedLabel}</span>
      </RouteLink>
    </li>}
  </ul>;
}
