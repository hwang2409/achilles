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

type Chat = ReturnType<typeof useActiveChat>;

// why offline: the connection notice above the transcript says it, so this line does not repeat it.
function statusLine(chat: Chat, sessionId: string | null) {
  if (sessionId === null) return "No messages yet.";
  switch (chat.phase) {
    case "loading": return chat.slow ? "Still opening the chat." : "Opening the chat.";
    case "busy": return BUSY[chat.reason];
    case "empty": return "No messages yet.";
    case "missing": return chat.otherProject ? "This chat belongs to another project. Open it in zeta." : "This chat no longer exists.";
    case "error": return `Could not open this chat. ${chat.error}`;
    case "offline": return "Waiting for zeta to open this chat.";
    default: return "";
  }
}

/** The chat a tab names, read-only: its transcript (kept while it reopens or zeta is away), or one plain line for why there is none. */
export function ChatTranscript({ owner, connection, sessionId }: { owner: ActiveChatOwner; connection: Connection; sessionId: string | null }) {
  const chat = useActiveChat(owner);
  const client = connection.client;
  const loadMedia = useMemo<LoadMedia | undefined>(() => {
    const read = historyImageLoader(client);
    return read && ((block, signal) => read(block.source.key, signal));
  }, [client]);
  const kept = chat.phase === "ready" ? chat : chat.phase === "loading" || chat.phase === "busy" || chat.phase === "offline" ? chat.previous : null;
  // the owner keeps the last chat while it switches; another tab's transcript never shows under this one
  const shown = kept?.sessionId === sessionId ? kept : null;
  const held = chat.phase === "ready" && shown && chat.access === "controlled_elsewhere";
  const line = shown ? (chat.phase === "busy" ? BUSY[chat.reason] : null) : statusLine(chat, sessionId);
  return <>
    {held && <div className="notice" role="status">
      <p>Read-only · this chat is open in another tab or app. Close it there, then try again.</p>
      <Button className="btn" onClick={owner.retry}>Try again</Button>
    </div>}
    {line && <div className={shown ? "notice" : "transcript-state"} role="status">
      <p>{line}</p>
      {/* an observer tab's own action is take control, in the connection notice above */}
      {(chat.phase === "error" || chat.phase === "busy") && !(connection.state.phase === "connected" && connection.state.authority === "observer") && <Button className="btn" onClick={owner.retry}>Try again</Button>}
    </div>}
    {shown && <ReadOnlyTranscript key={shown.sessionId} store={shown.store} loadMedia={loadMedia} sessionId={shown.sessionId} cwd={shown.cwd} />}
  </>;
}
