import type { RunEvent, RunItem } from "@fulcrum/core";
import type { ItemState } from "@fulcrum/react";
import { errorLine, tailText } from "./toolError";
import { toolBaseName, toolPhraseParts, type ToolPhrase } from "./toolPhrase";
import { toolArgumentSummary, toolPrimaryArgument } from "./ToolSummary";

// The one owner of what a tool row shows. A live chat and a replayed one (a reload, the Sessions reader) reach the same
// fulcrum items by different events, so every rule here reads only what both paths set. liveReplay.test.tsx holds it.

type ToolItem = Extract<RunItem, { type: "tool" }>;
export type ToolState = "running" | "done" | "failed" | Unran | "waiting";

export const TOOL_STATUS = {
  running: "Running", done: "Done", failed: "Failed", waiting: "Awaiting approval",
  denied: "Denied", stopped: "Stopped", "not answered": "Not answered",
} satisfies Record<ToolState, string>;

export type ApprovalWord = "allowed" | Unran;
export type Unran = "denied" | "stopped" | "not answered";

/** How an ended approval reads: only a stopped turn is "stopped"; zeta closes the rest unanswered (its controller left,
 * a restart, a child's cleanup), and an end with no stored outcome was not answered either. */
export function approvalWord(ended: RunEvent): ApprovalWord {
  // fulcrum sets an approval's `ended` (and a tool's `approval`) only from an approval_end
  const end = ended as Extract<RunEvent, { type: "approval_end" }>;
  if (end.decision === "approve") return "allowed";
  if (end.decision === "deny") return "denied";
  return end.decision === "abort" && end.data?.reason === "turn_canceled" ? "stopped" : "not answered";
}

/** One tool call's state, the same live and replayed. The order matters. */
export function toolState(item: ToolItem, awaitingApproval = false): ToolState {
  const approval = item.approval?.type === "approval_end" ? item.approval : undefined;
  const decision = approval?.decision;
  if (decision === "deny") return "denied";
  if (approval?.decision === "abort") return approvalWord(approval) === "stopped" ? "stopped" : "not answered";
  if (item.canceled) return "stopped";
  // before `active`: output that arrives after an error result (fulcrum keeps the error) does not undo the failure
  if (item.is_error) return "failed";
  if (item.active) return awaitingApproval ? "waiting" : "running";
  // every call that ended by itself has a result; one with none was ended with its turn (the user stopped it, or the
  // chat closed). zeta sends no tool_end for a call it cancels, while its stored history marks it canceled.
  return item.result ? "done" : "stopped";
}

const BODY: Record<ToolState, ItemState> = {
  running: "streaming", waiting: "streaming", done: "done", failed: "error", stopped: "canceled", denied: "error", "not answered": "canceled",
};

const FAMILIES = {
  read: ["toolFile", "File"], read_page_file: ["toolFile", "File"],
  edit: ["pencil", "Edit"], write: ["pencil", "Edit"],
  bash: ["terminal", "Terminal"], shell: ["terminal", "Terminal"], run_background: ["terminal", "Terminal"],
  search: ["magnifier", "Search"], websearch: ["magnifier", "Search"], fetch: ["globe", "Web"],
} as const;

function toolFamily(name: string, view: ToolItem["view"]) {
  const { server, tool } = toolBaseName(name);
  if (server) return ["plug", "MCP tool"] as const;
  const kind = view?.kind === "fetch" && "query" in view ? "search" : view?.kind ?? tool;
  return Object.hasOwn(FAMILIES, kind) ? FAMILIES[kind as keyof typeof FAMILIES] : ["toolGeneric", "Tool"] as const;
}

function toolDuration(ms: number | undefined) {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return undefined;
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`;
}

function hasEvidence(source: ToolItem["output"] | undefined, repeated: readonly (string | undefined)[] = []) {
  if (!source) return false;
  if (source.omission || source.protocolTruncated) return true;
  if (!source.retainedBytes) return false;
  if (source.length > 512) return true;
  const text = Array.from(source.chunks(), (chunk) => chunk.text).join("").trim();
  return text !== "" && !repeated.includes(text);
}

/** One presentation model, independent of how the store received the call. */
export function toolRow(item: ToolItem, cwd?: string | null, awaitingApproval = false) {
  const state = toolState(item, awaitingApproval);
  const name = item.tool_call.name.trim().slice(0, 260) || "unnamed tool";
  const tense = state === "running" || state === "waiting" ? "running" : state === "failed" ? "failed" : "done";
  const phrase: ToolPhrase = toolPhraseParts(name, item.tool_call.arguments, tense);
  const summary = toolArgumentSummary(item, cwd);
  const primary = toolPrimaryArgument(item);
  const fullShell = item.view?.kind === "shell" && primary && (primary.length > 72 || primary.includes("\n"));
  const error = state === "failed" ? errorLine(tailText(item.result?.finalContent ?? item.output), item.view?.kind === "shell" || name === "bash", cwd) : undefined;
  const { output, result, view } = item;
  // A replay may retain Zeta's cancellation marker even though no result arrived live.
  const repeated = [phrase.object, summary, error, state === "stopped" ? "tool execution canceled" : undefined];
  const hasBody = hasEvidence(output, repeated) || hasEvidence(result?.finalContent, repeated) || Boolean(result?.blocks?.length
    || (view?.kind === "edit" && hasEvidence(view.diff)) || (view?.kind === "write" && hasEvidence(view.content))
    || (view?.kind === "shell" && (hasEvidence(view.stdout) || hasEvidence(view.stderr) || view.exitCode !== undefined || fullShell))
    || (view?.kind === "search" && view.matches?.some((match) => hasEvidence(match)))
    || result?.truncated || item.tool_call.meta?.argumentsTruncated
    || (primary && primary.trim() !== summary && !phrase.code));
  return { state, name, phrase, summary, family: toolFamily(name, view), duration: toolDuration(view?.durationMs), error,
    hasBody, detail: fullShell ? undefined : primary, bodyState: BODY[state] };
}

const PRIORITY = ["failed", "waiting", "running", "denied", "not answered", "stopped", "done"] as const;

export function groupToolStatus(states: readonly ToolState[]) {
  const state = PRIORITY.find((state) => states.includes(state)) ?? "done";
  const failed = state === "failed" ? states.filter((member) => member === "failed").length : 0;
  return { state, label: failed ? `${failed} ${TOOL_STATUS.failed.toLowerCase()}` : TOOL_STATUS[state] };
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
