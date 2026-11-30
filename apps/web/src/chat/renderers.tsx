import { createContext, useContext, type ComponentProps } from "react";
import { createHighlighter } from "@fulcrum/highlight";
import { Markdown, type Fences, type MarkdownProps } from "@fulcrum/markdown/react";
import { Fallback, Message, Notification, useItem, useItemSelector, type Renderers } from "@fulcrum/react";
import { CodeFence } from "./CodeFence";
import { CompactTool, useOneTabStop } from "./CompactTool";
import { showsNothing } from "./toolRowState";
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
  if (item?.type === "notification" && item.event.type === "notification" && item.event.data?.kind === "task_exited") return <TaskExit data={item.event.data} />;
  if (item?.type !== "notification" || item.event.type !== "notification" || item.event.notification_id !== continuationNotification || typeof item.event.data?.text !== "string") return <Notification id={id} />;
  return <p className="chat-continuation" role="status">{item.event.data.text}</p>;
}

// zeta's note that a background task ended (kind task_exited: task_id, headline, exit_code, note) reads as a quiet tool
// line; its command and id are in the open body. Live it has no text (fulcrum showed "notification"), replayed it has
// zeta's "background task <id> exited (<code>); <command>": both now show the same line.
function TaskExit({ data }: { data: Record<string, unknown> }) {
  const ref = useOneTabStop<HTMLDetailsElement>(true);
  const code = typeof data.exit_code === "number" ? data.exit_code : undefined;
  const state = code === 0 ? "done" : code === undefined ? "stopped" : "failed";
  const line = { done: "Background task finished", failed: "Background task failed", stopped: "Background task stopped" }[state];
  const text = (key: string) => typeof data[key] === "string" && data[key] ? data[key] as string : undefined;
  return <details ref={ref} className="compact-tool" data-part="tool" data-kind="task-exit" data-state={state}>
    <summary data-part="tool-header"><span data-part="tool-phrase">{line}</span></summary>
    <div data-part="tool-body"><p data-part="tool-detail">
      {text("headline") && <span data-part="tool-argument">{text("headline")}</span>}
      <span>{[text("task_id") && `task ${text("task_id")}`, code !== undefined && code !== 0 && `exit code ${code}`, text("note")].filter(Boolean).join(" · ")}</span>
    </p></div>
  </details>;
}

/** An assistant message. One that shows nothing (toolRowState.ts) is an empty row, the same as a reload, which drops it. */
export function AssistantMessage({ id }: { id: string }) {
  const empty = useItemSelector(id, showsNothing);
  const ref = useOneTabStop<HTMLDivElement>(empty);
  return empty ? <div ref={ref} data-part="row-empty" hidden /> : <Message id={id} markdown={RichMarkdown} />;
}

// copy of App.tsx renderer; U7d removes the App.tsx original and imports this
export const renderers: Renderers = { notification: withChildRecovery(ChatNotification), unknown: withChildRecovery(Fallback), message: AssistantMessage, tool: CompactTool, error: ErrorRow };
