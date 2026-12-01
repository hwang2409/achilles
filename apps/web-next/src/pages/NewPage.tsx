import { ChatPane, NEW_CHAT_PAGE } from "../chat/ChatWorkspace";
import { chatDestination, type Destination } from "../layout/destinations";
import { TabMenu, ViewHeader } from "../layout/Placeholders";
import type { OpenDestination } from "../layout/RouteLink";
import { ConnectionNotice } from "../layout/Status";
import type { BuiltPage } from "./buildActivity";
import { watchBuild } from "./BuildReceipt";
import type { PageChat } from "./PageWorkspace";

/**
 * New page: a build prompt. Nothing exists until the first send, which creates one page build chat (create mode on) and
 * asks it to build the page. Once that send settles, this tab becomes the build chat's tab, which shows the build
 * receipt; the page opens in its own tab when the build is done.
 */
export function NewPage({ item, chat, close, replace, open }: {
  item: Destination; chat: PageChat; close: OpenDestination; replace: (from: Destination, to: Destination) => void; open: (page: BuiltPage) => void;
}) {
  return <>
    <ViewHeader title={item.title}>
      <TabMenu id="new-page-menu" item={item} close={close} />
    </ViewHeader>
    <ConnectionNotice connection={chat.connection} view={chat.view} />
    <ChatPane owner={chat.owner} connection={chat.connection} view={chat.view} keys={chat.keys} label="Describe the page"
      pageId={NEW_CHAT_PAGE} sessionId={null} purpose="page_build" build={open}
      adopt={(built) => { watchBuild(built.sessionId); replace(item, chatDestination(built.sessionId, built.title)); }} />
  </>;
}
