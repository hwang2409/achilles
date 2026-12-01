import { useLayoutEffect, useState, useSyncExternalStore } from "react";
import type { ActiveChatOwner } from "../chat/activeChatOwner";
import { mountComposer, type ComposerTarget } from "./composerOwner";

const idle = () => null;
const unsubscribe = () => () => {};

export function useComposerDelivery(activeChat: ActiveChatOwner, { pageId, sessionId }: ComposerTarget) {
  const [mounted, setMounted] = useState<{ activeChat: ActiveChatOwner; pageId: string; sessionId: string | null; slot: ReturnType<typeof mountComposer> } | null>(null);
  useLayoutEffect(() => {
    const slot = mountComposer(activeChat, { pageId, sessionId });
    setMounted({ activeChat, pageId, sessionId, slot });
    return slot.dispose;
  }, [activeChat, pageId, sessionId]);
  const slot = mounted?.activeChat === activeChat && mounted.pageId === pageId && mounted.sessionId === sessionId ? mounted.slot : null;
  const model = useSyncExternalStore(slot?.delivery.subscribe ?? unsubscribe, slot?.delivery.getModel ?? idle, idle);
  return slot && model ? { ...slot, model } : null;
}
