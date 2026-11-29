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
  const code = item?.type === "error" && item.event.type === "error" ? item.event.error.code : undefined;
  if (recovery?.id === id) return <AuthErrorRecovery key={`${recovery.sessionId}:${id}:${recovery.canWrite}`} {...recovery} code={code} />;
  return <><Fallback id={id} />{code === "auth_error" && <a href={settingsHref("accounts")}>Open accounts</a>}</>;
}
// copy of App.tsx renderer; U7d removes the App.tsx original and imports this
export function ChatNotification({ id }: { id: string }) {
  const item = useItem(id);
  if (item?.type !== "notification" || item.event.type !== "notification" || item.event.notification_id !== continuationNotification || typeof item.event.data?.text !== "string") return <Notification id={id} />;
  return <p className="chat-continuation" role="status">{item.event.data.text}</p>;
}

// copy of App.tsx renderer; U7d removes the App.tsx original and imports this
export const renderers: Renderers = { notification: withChildRecovery(ChatNotification), unknown: withChildRecovery(Fallback), message: ({ id }) => <Message id={id} markdown={RichMarkdown} />, tool: CompactTool, error: ErrorRow };
