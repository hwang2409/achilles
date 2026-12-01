export function acceptsBridgeMessage(event: MessageEvent, source: Window | null, pageId: string, revision: number) {
  const message = event.data;
  if (!source || event.source !== source || event.origin !== "null" || !message || message.pageId !== pageId || message.revision !== revision) return false;
  if (message.runtimeError || message.frameError === "missing_artifact") return true;
  if (Object.hasOwn(message, "eventsAfter")) return event.ports?.length === 1 &&
    (message.eventsAfter === null || (typeof message.eventsAfter === "string" && message.eventsAfter.length <= 19));
  if (typeof message.requestId === "string" && (Object.hasOwn(message, "serverRequest") || Object.hasOwn(message, "jobRequest"))) return true;
  if (typeof message.requestId !== "string" || typeof message.collection !== "string") return false;
  return ["list", "insert"].includes(message.method) || (["update", "delete"].includes(message.method) && typeof message.id === "string");
}
