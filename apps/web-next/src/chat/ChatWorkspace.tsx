import { ChatMenu, ViewHeader } from "../layout/Placeholders";
import { chatIdOf, type Destination } from "../layout/destinations";
import type { OpenDestination } from "../layout/RouteLink";
import { ConnectionNotice, type ConnectionView } from "../layout/Status";
import type { Connection } from "../zeta/connection";
import type { ActiveChatOwner } from "./activeChatOwner";
import { ChatTranscript } from "./ChatTranscript";

/** A chat tab: the app's one active-chat owner follows the tab's session, so other tabs hold no session. */
export function ChatWorkspace({ item, close, owner, connection, view }: {
  item: Destination; close: OpenDestination; owner: ActiveChatOwner; connection: Connection; view: ConnectionView;
}) {
  return <>
    <ViewHeader title={item.title} context="fulcrum">
      <ChatMenu id="chat-menu" item={item} close={close} />
    </ViewHeader>
    <ConnectionNotice connection={connection} view={view} />
    <ChatTranscript owner={owner} connection={connection} sessionId={chatIdOf(item)} />
  </>;
}
