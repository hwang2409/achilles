import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { ActiveChatOwner } from "../chat/activeChatOwner";
import type { Connection } from "../zeta/connection";
import type { DeliveryOptions } from "./composerDelivery";
import { mountComposer, type ComposerTarget } from "./composerOwner";

const idle = () => null;
const unsubscribe = () => () => {};

/** No slot while `target` is null (the chat's page is not known yet). `onCommand` may change on every render: the slot calls the latest. */
export function useComposerDelivery(activeChat: ActiveChatOwner, connection: Connection, target: ComposerTarget | null, onCommand?: DeliveryOptions["onCommand"]) {
  const pageId = target?.pageId ?? null;
  const sessionId = target?.sessionId ?? null;
  const purpose = target?.purpose;
  const fromPane = target?.fromPane;
  const command = useRef(onCommand);
  command.current = onCommand;
  const [mounted, setMounted] = useState<{ activeChat: ActiveChatOwner; connection: Connection; pageId: string | null; sessionId: string | null; purpose: ComposerTarget["purpose"]; fromPane: ComposerTarget["fromPane"]; slot: ReturnType<typeof mountComposer> } | null>(null);
  useLayoutEffect(() => {
    if (pageId === null) return;
    const slot = mountComposer(activeChat, { pageId, sessionId, purpose, fromPane }, { connection, onCommand: (parsed, draft) => command.current?.(parsed, draft) ?? false });
    setMounted({ activeChat, connection, pageId, sessionId, purpose, fromPane, slot });
    return slot.dispose;
  }, [activeChat, connection, pageId, sessionId, purpose, fromPane]);
  const slot = pageId !== null && mounted?.activeChat === activeChat && mounted.connection === connection && mounted.pageId === pageId && mounted.sessionId === sessionId && mounted.purpose === purpose && mounted.fromPane === fromPane ? mounted.slot : null;
  const model = useSyncExternalStore(slot?.delivery.subscribe ?? unsubscribe, slot?.delivery.getModel ?? idle, idle);
  return slot && model ? { ...slot, model } : null;
}
