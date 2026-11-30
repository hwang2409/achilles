import { toolPhraseParts } from "../chat/toolPhrase";
import { duration } from "./childControls";
import type { AgentRun, Retry } from "./reads";

type Run = Pick<AgentRun, "status" | "waiting" | "retry" | "currentStep" | "elapsedSeconds">;

// zeta's step while it holds a run until a rate or subscription limit resets ("turn 3: rate-limited until 14:05 (…)")
const LIMIT = /^(rate-limited|subscription limit) until ([^;(]+)/;
const stepRest = (step: string) => (/^turn \d+: ([\s\S]*)$/.exec(step)?.[1] ?? step).trim();
/** A running run held until a limit resets is paused, not working. */
export const held = (run: Pick<AgentRun, "status" | "currentStep">) => run.status === "running" && LIMIT.test(stepRest(run.currentStep ?? ""));

/** One plain word for a run's state, the same on every agents surface. */
export function agentStateWord(run: Pick<AgentRun, "status" | "waiting" | "retry" | "currentStep">): string {
  if (run.waiting || run.status === "waiting") return "Needs you";
  if (run.retry || run.status === "suspended" || held(run)) return "Paused";
  switch (run.status) {
    case "running": case "finishing": return "Working";
    case "idle": return "Idle";
    case "completed": return "Done";
    case "failed": return "Failed";
    // a canceled run was stopped, most often by the user: never "canceled"
    case "canceled": return "Stopped";
    default: return "Unknown";
  }
}

// toolPhrase speaks in the past ("Ran ls"); a live step is happening now ("Running ls"), an approval asks first ("to run ls")
const VERBS: Record<string, [now: string, ask: string]> = {
  Ran: ["Running", "run"], Read: ["Reading", "read"], Edited: ["Editing", "edit"], Wrote: ["Writing", "write"],
  Searched: ["Searching", "search"], Fetched: ["Fetching", "fetch"], Started: ["Starting", "start"], Checked: ["Checking", "check"],
  Updated: ["Updating", "update"], Loaded: ["Loading", "load"], Created: ["Creating", "create"], Used: ["Using", "use"],
  Stopped: ["Stopping", "stop"], Sent: ["Sending", "send"], Asked: ["Asking", "ask"], Finished: ["Finishing", "finish"],
  Listed: ["Listing", "list"], Resolved: ["Resolving", "resolve"], Looked: ["Looking", "look"], Uploaded: ["Uploading", "upload"],
  Inspected: ["Inspecting", "inspect"], Restored: ["Restoring", "restore"],
};
// what a tool acts on when its arguments are not known (an approval step names only the tool)
const NOUN: Record<string, string> = { bash: "a command", run_background: "a command", read: "a file", edit: "a file", write: "a file", fetch: "a web page" };

function phrase(name: string, json: string | undefined, tense: 0 | 1) {
  let args: unknown = {};
  // zeta bounds the step at 3998 characters, so long arguments arrive cut off: the tool name still reads
  try { if (json) args = JSON.parse(json); } catch { /* the phrase without its object */ }
  const { verb, object } = toolPhraseParts(name, args);
  const [first, ...rest] = verb.split(" ");
  const known = VERBS[first!];
  const said = known ? [known[tense], ...rest].join(" ") : tense ? `use ${verb.toLowerCase()}` : `Using ${verb.toLowerCase()}`;
  const thing = object ?? (rest.length ? undefined : NOUN[name.trim().toLowerCase()]);
  return thing ? `${said} ${thing}` : said.replace(/:$/, "");
}

const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
// zeta's planned probe time against this browser's clock; past it, the row waits for the next read
export const retryText = (retry: Retry, now: number) => retry.state === "stopped" || retry.nextAt === undefined ? "stopped retrying"
  : retry.nextAt <= now ? "retrying now…" : `retries in ${duration(Math.ceil((retry.nextAt - now) / 1000))}`;

// zeta's live step text (agent/runner.py, core/agent_state.py, agent/run_consumer.py) in plain words
function stepLine(step: string): string {
  const rest = stepRest(step);
  const tool = /^tool: (\S+)(?: ([\s\S]*))?$/.exec(rest);
  if (tool) return phrase(tool[1]!, tool[2], 0);
  const approval = /^approval pending: (\S+)/.exec(rest);
  if (approval) return `Waiting for your approval to ${phrase(approval[1]!, undefined, 1)}`;
  const limit = LIMIT.exec(rest);
  if (limit) return `Paused: ${limit[1] === "rate-limited" ? "rate limited" : "subscription limit"} until ${limit[2]!.trim()}`;
  switch (rest) {
    case "": case "starting": case "admitting request": return "Starting";
    case "thinking": return "Thinking";
    case "finishing": return "Finishing up";
    case "running follow-up": return "Working on a follow-up";
    case "recovering interrupted work": case "provider hold ended": return "Resuming";
    case "idle, waiting for follow-up": return "Waiting for a follow-up";
  }
  return sentence(rest);
}

/** What the run is doing now, in plain words: never zeta's raw step or its JSON arguments. `now` is wall time in ms. */
export function doingLine(run: Run, now = Date.now()): string {
  if (run.retry) return `Paused: model provider unavailable · ${retryText(run.retry, now)}`;
  if (run.waiting === "needs approval") {
    const asked = run.currentStep && /approval pending: /.test(run.currentStep) ? stepLine(run.currentStep) : "";
    return asked.startsWith("Waiting for your approval") ? asked : "Waiting for your approval";
  }
  if (run.waiting === "needs input") return "Waiting for your answer";
  const step = run.currentStep ?? "";
  switch (run.status) {
    case "running": case "finishing": return stepLine(step);
    case "waiting": return "Waiting for you";
    case "idle": return "Waiting for a follow-up";
    // the same "3 min" a list row's "5 min ago" uses: one time format per row
    case "completed": return run.elapsedSeconds !== undefined && run.elapsedSeconds >= 60 ? `Done · ${span(run.elapsedSeconds * 1000)}` : "Done";
    case "failed": return /^lost/.test(step) ? "Stopped: its zeta process exited" : "Stopped with an error";
    case "canceled": return "Stopped";
    case "suspended":
      if (step.startsWith("suspended (parent crashed)")) return "Paused: zeta stopped unexpectedly";
      if (step.startsWith("recovery blocked")) return "Paused: could not resume";
      if (step.startsWith("suspended: provider unavailable")) return "Paused: model provider unavailable";
      return "Paused when its chat closed";
  }
  return "State unknown";
}

/** "under a minute", "14 min", "2 h 5 min", "3 days": a span a person reads at a glance. */
export function span(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return "under a minute";
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`;
  return `${Math.floor(hours / 24)} days`;
}

/** The task text without a leading role word that repeats the profile: "lead" + "Lead (restart 2): fix X" -> "(restart 2): fix X". */
export function taskText(run: Pick<AgentRun, "agentType" | "description">): string {
  const task = run.description?.trim() ?? "";
  const profile = run.agentType?.trim();
  if (!profile || !task) return task;
  const escaped = profile.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return task.replace(new RegExp(`^${escaped}(?![\\w-])[:\\s-]*`, "i"), "") || task;
}
