import type { createRunStore, RunItem } from "@fulcrum/core";
import { tailText } from "../chat/toolError";
import { toolState } from "../chat/toolRowState";

// The one owner of what a page build chat shows about its build. It reads only the attached chat's store, which a live
// chat and a reload (zeta history replayed into the store) fill the same way, so the state survives tab switches and reloads.
export type BuildState = "building" | "needs you" | "done" | "unfinished" | "failed";
export type BuiltPage = { id: string; route: string; title: string };
/** `request`: the chat's first message, for an explicit Try again. `why`: a failed build's reason in plain words. */
export type RunStore = ReturnType<typeof createRunStore>;
export type Build = { state: BuildState; pages: BuiltPage[]; why?: string; request: string };

const CREATE_PAGE = "achilles__create_page";
const object = (value: unknown): Record<string, unknown> | undefined => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const isRoute = (route: unknown): route is string => typeof route === "string" && /^\/(?!\/)[^?#\\\s]+$/.test(route);
// a call that never ran is not a failure: the user denied it, zeta canceled it, or zeta asks again after a restart.
const notRun = ["tool execution denied", "tool execution canceled", "tool changed after approval"];

// Codes whose hint is not a sentence for people (compile_error's hint is compiler output; conflict has none).
const codeReasons: Record<string, string> = { compile_error: "The page code did not compile", conflict: "That page address is already used" };
const fallbackReason = "The page could not be built";
/** A failed create_page result in plain words: the first clause of its hint, never a code or JSON. */
export function plainReason(content: unknown) {
  let text = typeof content === "string" ? content : "";
  try {
    const document = object(JSON.parse(text));
    if (document) {
      // the route hint is an instruction to the model; the user did not choose the address
      if (document.code === "invalid_input" && document.path === "/route") return "That page address is not allowed";
      const reason = typeof document.code === "string" ? codeReasons[document.code] : undefined;
      if (reason) return reason;
      text = typeof document.hint === "string" ? document.hint.split(/[:;]|\.(?:\s|$)/)[0]! : "";
    }
  } catch {
    // zeta cuts a long tool result (a big compile error), so its JSON does not parse: name its code, never show the JSON
    if (text.trimStart().startsWith("{")) return codeReasons[/"code":\s*"([a-z_]+)"/.exec(text)?.[1] ?? ""] ?? fallbackReason;
  }
  const line = text.split("\n")[0]!.trim().replace(/\.$/, "");
  if (!line) return fallbackReason;
  // a line that starts with a path or code keeps its case, as in the transcript
  return (/^\S*[/\\._`\d]/.test(line) ? line : line[0]!.toUpperCase() + line.slice(1)).slice(0, 160);
}

type Tool = Extract<RunItem, { type: "tool" }>;
function createdPage(item: Tool): BuiltPage | undefined {
  try {
    const result = object(JSON.parse(tailText(item.result?.finalContent ?? item.output)));
    const title = item.tool_call.arguments.title;
    if (typeof result?.page_id === "string" && result.page_id && isRoute(result.route)) {
      return { id: result.page_id, route: result.route, title: typeof title === "string" && title.trim() ? title.trim() : result.route };
    }
  } catch { /* an unknown result shape is no page */ }
  return undefined;
}

/** The build state the chat's store proves, or null before its first message. */
export function readBuild(store: Pick<RunStore, "getState" | "getItem">): Build | null {
  const state = store.getState();
  const pages = new Map<string, BuiltPage>();
  let request: string | undefined;
  let failure: string | undefined;
  let lastCreateFailed = false;
  let errored = false;
  let approval = false;
  let answered = false;
  for (const { id } of state.outline) {
    const item = store.getItem(id);
    answered = item?.type !== "user";
    if (item?.type === "user") {
      if (request === undefined && item.event.type === "user_message") request = item.event.text.trim();
      // an error or a failed create_page before the newest message belongs to an earlier turn
      errored = false;
      lastCreateFailed = false;
      failure = undefined;
    }
    if (item?.type === "error") errored = true;
    if (item?.type === "approval" && !item.ended) approval = true;
    if (item?.type !== "tool" || item.tool_call.name !== CREATE_PAGE) continue;
    const ended = toolState(item);
    if (ended === "running" || ended === "stopped" || ended === "denied") continue;
    const page = ended === "done" ? createdPage(item) : undefined;
    const content = tailText(item.result?.finalContent ?? item.output);
    if (page) pages.set(page.id, page);
    if (page || (ended === "failed" && !notRun.some((prefix) => content.startsWith(prefix)))) {
      lastCreateFailed = !page;
      failure = page ? undefined : plainReason(content);
    }
  }
  if (request === undefined) return null;
  const built = [...pages.values()];
  if (approval) return { state: "needs you", pages: built, request };
  // a message nothing has answered yet: its turn has not started (a send that just settled)
  if (state.turn === "running" || state.agent === "running" || !answered) return { state: "building", pages: built, request };
  if (lastCreateFailed) return { state: "failed", pages: built, why: failure, request };
  if (errored || state.endOutcome === "failed") return { state: "failed", pages: built, why: "The build chat stopped with an error", request };
  // shortcut: a chat whose create_page result sits in an older, unloaded history page reads unfinished; builds are short chats
  return { state: built.length ? "done" : "unfinished", pages: built, request };
}
