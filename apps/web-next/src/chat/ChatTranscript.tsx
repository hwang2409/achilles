import { useMemo } from "react";
import type { LoadMedia } from "@fulcrum/react";
import type { Connection } from "../zeta/connection";
import { Button } from "../layout/Button";
import type { ActiveChatOwner } from "./activeChatOwner";
import { historyImageLoader } from "./mediaStore";
import { ReadOnlyTranscript } from "./ReadOnlyTranscript";
import { useActiveChat } from "./useActiveChat";

const BUSY = {
  turn: "Another chat is running a turn. This chat opens when it ends.",
  parked_limit: "Zeta keeps too many chats running in the background. Stop one, then try again.",
  resident_limit: "Zeta has too many open chats. Close a chat tab, then try again.",
};

/** The active chat's transcript, or one plain line for why there is none. */
export function ChatTranscript({ owner, connection }: { owner: ActiveChatOwner; connection: Connection }) {
  const chat = useActiveChat(owner);
  const client = connection.client;
  const loadMedia = useMemo<LoadMedia | undefined>(() => {
    const read = historyImageLoader(client);
    return read && ((block, signal) => read(block.source.key, signal));
  }, [client]);
  const shown = chat.phase === "ready" ? chat : chat.phase === "loading" || chat.phase === "busy" ? chat.previous : null;
  if (shown) return <ReadOnlyTranscript key={shown.sessionId} store={shown.store} loadMedia={loadMedia} sessionId={shown.sessionId} cwd={shown.cwd} />;
  const line = chat.phase === "loading" ? (chat.slow ? "Still opening the chat." : "Opening the chat.")
    : chat.phase === "busy" ? BUSY[chat.reason]
    : chat.phase === "empty" ? "No messages yet."
    : chat.phase === "missing" ? "This chat no longer exists."
    : chat.phase === "error" ? chat.error
    : chat.phase === "offline" ? "Not connected to zeta." : "";
  return <div className="transcript-state" role="status">
    <p>{line}</p>
    {chat.phase === "error" && <Button className="btn" onClick={owner.retry}>Try again</Button>}
  </div>;
}
