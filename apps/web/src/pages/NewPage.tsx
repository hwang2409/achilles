import { useEffect } from "react";
import { ChatPane, NEW_CHAT_PAGE } from "../chat/ChatWorkspace";
import { chatDestination, type Destination } from "../layout/destinations";
import { TabMenu, ViewHeader } from "../layout/ViewHeader";
import type { OpenDestination } from "../layout/RouteLink";
import { ConnectionNotice } from "../layout/Status";
import type { BuiltPage } from "./buildActivity";
import { adopt, unadopted } from "./buildOwner";
import type { PageChat } from "./PageWorkspace";

/**
 * New page: a build prompt. Nothing exists until the first send, which creates one page build chat (create mode on) and
 * asks it to build the page. Once that send settles (or after a reload, at once), this tab becomes the build chat's tab,
 * which shows the build receipt; the page opens in its own tab when the build is done.
 */
export function NewPage({ item, chat, close, replace, open }: {
  item: Destination; chat: PageChat; close: OpenDestination; replace: (from: Destination, to: Destination) => void; open: (page: BuiltPage) => void;
}) {
  const take = (sessionId: string, title: string) => { adopt(sessionId); replace(item, chatDestination(sessionId, title)); };
  // a reload before this tab took its build's chat: take it now, so a second send cannot start a second build
  useEffect(() => { const resumed = unadopted(); if (resumed) take(resumed, item.title); }, []);
  return <div className="agent-shell">
    <ViewHeader title={item.title}>
      <TabMenu id="new-page-menu" item={item} close={close} />
    </ViewHeader>
    <ConnectionNotice connection={chat.connection} view={chat.view} />
    <ChatPane owner={chat.owner} connection={chat.connection} view={chat.view} keys={chat.keys} label="Describe the page"
      pageId={NEW_CHAT_PAGE} sessionId={null} purpose="page_build" build={open}
      empty="Describe the page you want. Achilles builds it and opens it in a new tab."
      // the box is the only action here; a phone keeps its keyboard closed until the user taps the box
      autoFocus={matchMedia("(pointer: fine)").matches}
      adopt={(built) => take(built.sessionId, built.title)} />
  </div>;
}
