import type { OpenDestination } from "../layout/RouteLink";
import { ArchivedList } from "../pages/ArchivedPages";
import { archivedOn } from "../pages/PageView";
import { archiveChat } from "./ChatMenu";
import { catalogRows, OTHER_PROJECT, type ChatCatalogOwner } from "./chatCatalogOwner";
import { rowDestination, useChatCatalog } from "./ChatTree";

export function ArchivedChats({ catalog, open }: { catalog: ChatCatalogOwner; open: OpenDestination }) {
  const { archived, scopes } = useChatCatalog(catalog);
  const when = new Map(archived.chats.map((chat) => [chat.session_id, chat.archived_at]));
  const rows = catalogRows(archived.chats, scopes).map((row) => ({
    id: row.sessionId, title: row.title, label: row.twin ? `${row.title} (${row.twin})` : row.title, item: rowDestination(row),
    // a chat waiting on an approval says so, in the waiting style, so an archived approval can be found
    meta: [row.attention && row.meta, row.usable ? row.twin : OTHER_PROJECT, archivedOn(when.get(row.sessionId) ?? "")].filter(Boolean).join(" · "),
    attention: row.attention,
  }));
  return <ArchivedList title="Archived chats" blurb="Archive hides a chat from Chats and search. The chat is kept, and a new message in it restores it." noun="chats"
    list={archived} rows={rows} restore={(id) => archiveChat(id, false)} reload={catalog.reload} more={() => catalog.more("archived")} open={open} />;
}
