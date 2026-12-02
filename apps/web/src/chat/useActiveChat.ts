import { useSyncExternalStore } from "react";
import type { ActiveChatOwner } from "./activeChatOwner";

export function useActiveChat(owner: ActiveChatOwner) {
  return useSyncExternalStore(owner.subscribe, owner.getSnapshot);
}
