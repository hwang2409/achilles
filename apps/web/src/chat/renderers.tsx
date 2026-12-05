import { createHighlighter } from "@fulcrum/highlight";
import { parseMarkdown, type Block } from "@fulcrum/markdown";
import { Markdown, type Fences, type MarkdownProps } from "@fulcrum/markdown/react";
import { useContext, useMemo } from "react";
import { Fallback, Message, Notification, useItem, useItemSelector, type Renderers } from "@fulcrum/react";
import { CodeFence } from "./CodeFence";
import { CompactTool, useOneTabStop } from "./CompactTool";
import { showsNothing } from "./toolRowState";
import { withChildRecovery } from "./ChildRecoveryNotice";
import { continuationNotification } from "./continuation";
import { accountsHref } from "../accounts/returnPath";
import { AuthRecovery, AuthRecoveryContext } from "./AuthRecovery";

const highlight = createHighlighter();
addEventListener("pagehide", () => highlight.dispose(), { once: true });
const fences: Fences = new Proxy({}, { get: () => CodeFence });
export function RichMarkdown(props: MarkdownProps) {
  const source = useMemo(() => props.streaming ? props.source : closeFence(props.source), [props.source, props.streaming]);
  return <Markdown {...props} source={source} highlight={highlight} fences={fences} />;
}
const endsOpen = (blocks: readonly Block[]): boolean => {
  const last = blocks.at(-1);
  if (last?.type === "code") return !!last.open;
  if (last?.type === "blockquote") return endsOpen(last.children);
  return last?.type === "list" ? endsOpen(last.items.at(-1)?.children ?? []) : false;
};
// fulcrum reads a fence with no closing line as still streaming (a live viewer that follows its tail). A finished
// message can still end inside a fence (zeta cuts long history text), so it gets the closing line it lost.
function closeFence(source: string) {
  if (!endsOpen(parseMarkdown(source))) return source;
  for (const mark of ["`", "~"]) {
    const closed = `${source}\n${mark.repeat(64)}\n`;
    if (!endsOpen(parseMarkdown(closed))) return closed;
  }
  return source;
}
export function ErrorRow({ id }: { id: string }) {
  const item = useItem(id);
  const recovery = useContext(AuthRecoveryContext);
  const error = item?.type === "error" && item.event.type === "error" ? item.event.error : undefined;
  const code = error?.code;
  const plain = code !== "auth_error" && error ? providerErrorLine(error.message) : undefined;
  // the provider's raw reply (JSON, request ids, retry seconds) is for a bug report: one plain line, the rest when asked
  if (plain) return <div data-part="item" data-kind="error" data-state="error" data-id={id}>
    <div>{plain}</div>
    <details><summary>Details</summary><div style={rawText}>{error!.message}</div></details>
  </div>;
  // the newest auth error of a chat tab is one recovery card with the error in it; an older one (or a read-only transcript) only the link
  if (code === "auth_error" && recovery?.id === id) return <AuthRecovery id={id} error={error!.message} />;
  return <><Fallback id={id} />{code === "auth_error" && <a href={accountsHref(location.pathname)}>Open accounts</a>}</>;
}
// as fulcrum's own error row draws its text: wrapped, never one wide line
const rawText = { whiteSpace: "pre-wrap", overflowWrap: "anywhere" } as const;
/** one plain line for a model service's HTTP error ("Anthropic HTTP 429: {…}"), or undefined for any other error */
export function providerErrorLine(message: string) {
  const status = /\bHTTP\s+([45]\d\d)\b/.exec(message)?.[1];
  if (!status) return;
  return status === "429" || /rate_limit/.test(message) ? "The model was rate-limited. Zeta stopped." : "The model service returned an error.";
}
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

const UnknownEvent = withChildRecovery(Fallback);
function ChatUnknownEvent({ id }: { id: string }) {
  const item = useItem(id);
  return item?.type === "unknown" && item.event.type === "unknown" && item.event.name === "session_settings_changed"
    ? null : <UnknownEvent id={id} />;
}

export const renderers: Renderers = { notification: withChildRecovery(ChatNotification), unknown: ChatUnknownEvent, message: AssistantMessage, tool: CompactTool, error: ErrorRow };
