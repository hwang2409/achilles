import { createContext, useContext, type ComponentProps } from "react";
import { createHighlighter } from "@fulcrum/highlight";
import { Markdown, type Fences, type MarkdownProps } from "@fulcrum/markdown/react";
import { Fallback, Message, Notification, useItem, type Renderers } from "@fulcrum/react";
import { CodeFence } from "./CodeFence";
import { CompactTool } from "./CompactTool";
import { AuthErrorRecovery } from "./AuthErrorRecovery";
import { withChildRecovery } from "./ChildRecoveryNotice";
import { continuationNotification } from "./continuation";
import { settingsHref } from "../surface/routes";

// copy of App.tsx renderer; U7d removes the App.tsx original and imports this
const highlight = createHighlighter();
addEventListener("pagehide", () => highlight.dispose(), { once: true });
// copy of App.tsx renderer; U7d removes the App.tsx original and imports this
const fences: Fences = new Proxy({}, { get: () => CodeFence });
// copy of App.tsx renderer; U7d removes the App.tsx original and imports this
export const RichMarkdown = (props: MarkdownProps) => <Markdown {...props} highlight={highlight} fences={fences} />;
// copy of App.tsx renderer; U7d removes the App.tsx original and imports this
export const AuthRecoveryContext = createContext<({ id: string; sessionId: string } & Omit<ComponentProps<typeof AuthErrorRecovery>, "code">) | null>(null);
// copy of App.tsx renderer; U7d removes the App.tsx original and imports this
export function ErrorRow({ id }: { id: string }) {
  const recovery = useContext(AuthRecoveryContext);
  const item = useItem(id);
  const error = item?.type === "error" && item.event.type === "error" ? item.event.error : undefined;
  const code = error?.code;
  if (recovery?.id === id) return <AuthErrorRecovery key={`${recovery.sessionId}:${id}:${recovery.canWrite}`} {...recovery} code={code} />;
  const plain = code !== "auth_error" && error ? providerErrorLine(error.message) : undefined;
  // the provider's raw reply (JSON, request ids, retry seconds) is for a bug report: one plain line, the rest when asked
  if (plain) return <div data-part="item" data-kind="error" data-state="error" data-id={id}>
    <div>{plain}</div>
    <details><summary>Details</summary><div style={rawText}>{error!.message}</div></details>
  </div>;
  return <><Fallback id={id} />{code === "auth_error" && <a href={settingsHref("accounts")}>Open accounts</a>}</>;
}
// as fulcrum's own error row draws its text: wrapped, never one wide line
const rawText = { whiteSpace: "pre-wrap", overflowWrap: "anywhere" } as const;
/** one plain line for a model service's HTTP error ("Anthropic HTTP 429: {…}"), or undefined for any other error */
export function providerErrorLine(message: string) {
  const status = /\bHTTP\s+([45]\d\d)\b/.exec(message)?.[1];
  if (!status) return;
  return status === "429" || /rate_limit/.test(message) ? "The model was rate-limited. Zeta stopped." : "The model service returned an error.";
}
// copy of App.tsx renderer; U7d removes the App.tsx original and imports this
export function ChatNotification({ id }: { id: string }) {
  const item = useItem(id);
  if (item?.type !== "notification" || item.event.type !== "notification" || item.event.notification_id !== continuationNotification || typeof item.event.data?.text !== "string") return <Notification id={id} />;
  return <p className="chat-continuation" role="status">{item.event.data.text}</p>;
}

// copy of App.tsx renderer; U7d removes the App.tsx original and imports this
export const renderers: Renderers = { notification: withChildRecovery(ChatNotification), unknown: withChildRecovery(Fallback), message: ({ id }) => <Message id={id} markdown={RichMarkdown} />, tool: CompactTool, error: ErrorRow };
