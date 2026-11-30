import type { RunItem } from "@fulcrum/core";
import type { ItemState } from "@fulcrum/react";
import { errorLine, tailText } from "./toolError";
import { toolPhraseParts, type ToolPhrase } from "./toolPhrase";

// The one owner of what a tool row shows. A live chat and a replayed one (a reload, the Sessions reader) reach the same
// fulcrum items by different events, so every rule here reads only what both paths set. liveReplay.test.tsx holds it.

type ToolItem = Extract<RunItem, { type: "tool" }>;
export type ToolState = "running" | "done" | "failed" | "stopped" | "denied";
export type ToolRow = {
  state: ToolState;
  /** the verb in the tense of the state: "Reading app.ts", "Read app.ts", "Couldn't read app.ts" */
  phrase: ToolPhrase;
  /** a mark right after the phrase while it runs or after it failed */
  mark?: "running" | "failed";
  /** a decision is a word */
  word?: "Stopped" | "Denied";
  /** a failed call's cause in one plain line */
  error?: string;
  /** the state fulcrum's tool bodies take */
  bodyState: ItemState;
};

/** One tool call's state, the same live and replayed. The order matters. */
export function toolState(item: ToolItem): ToolState {
  const decision = item.approval?.type === "approval_end" ? item.approval.decision : undefined;
  if (decision === "deny") return "denied";
  if (decision === "abort" || item.canceled) return "stopped";
  // before `active`: output that arrives after an error result (fulcrum keeps the error) does not undo the failure
  if (item.is_error) return "failed";
  if (item.active) return "running";
  // every call that ended by itself has a result; one with none was ended with its turn (the user stopped it, or the
  // chat closed). zeta sends no tool_end for a call it cancels, while its stored history marks it canceled.
  return item.result ? "done" : "stopped";
}

const BODY: Record<ToolState, ItemState> = { running: "streaming", done: "done", failed: "error", stopped: "canceled", denied: "error" };

/** Everything a tool call's closed line shows; cwd is the chat folder, or null when unknown. */
export function toolRow(item: ToolItem, cwd?: string | null): ToolRow {
  const state = toolState(item);
  const name = item.tool_call.name.trim().slice(0, 260) || "unnamed tool";
  // a stopped or denied call keeps the phrase of what it was asked to do; the word says how it ended
  const phrase = toolPhraseParts(name, item.tool_call.arguments, state === "running" || state === "failed" ? state : "done");
  const row: ToolRow = { state, phrase, bodyState: BODY[state] };
  if (state === "running" || state === "failed") row.mark = state;
  if (state === "stopped") row.word = "Stopped";
  if (state === "denied") row.word = "Denied";
  if (state === "failed") row.error = errorLine(tailText(item.result?.finalContent ?? item.output), item.view?.kind === "shell" || name === "bash", cwd);
  return row;
}

/**
 * A message row that shows nothing: done streaming, with no text and no block that has any (an attachment counts).
 * zeta commits an assistant turn that only called tools as a message with no content, blank text, or blank reasoning
 * (codex sends encrypted reasoning with no summary as an empty thinking block with a signature); a redacted thinking
 * block has no text either. Replay drops all of these, so a live chat hides them too, and they do not split the calls
 * around them.
 */
export function showsNothing(item: RunItem | undefined): boolean {
  return item?.type === "message" && !item.active && !item.text?.trim()
    && item.message.content.every((block) => (block.type === "text" || block.type === "reasoning") && !String(block.text ?? "").trim());
}
