import { oneLine } from "./ToolSummary";

/** A tool call in plain words: a verb, then what it acted on. `code` marks an object that is a command, file, or host. */
export type ToolPhrase = { verb: string; object?: string; code?: boolean };
/** Which tense the verb takes: "Read app.ts", "Reading app.ts", "Couldn't read app.ts". */
export type PhraseTense = "done" | "running" | "failed";

// one table of verb forms for every tool line and group line: [done, running, base]; the failed form is "Couldn't <base>"
const VERBS = {
  ask: ["Asked", "Asking", "ask"],
  check: ["Checked", "Checking", "check"],
  create: ["Created", "Creating", "create"],
  edit: ["Edited", "Editing", "edit"],
  fetch: ["Fetched", "Fetching", "fetch"],
  finish: ["Finished", "Finishing", "finish"],
  inspect: ["Inspected", "Inspecting", "inspect"],
  list: ["Listed", "Listing", "list"],
  load: ["Loaded", "Loading", "load"],
  lookUp: ["Looked up", "Looking up", "look up"],
  read: ["Read", "Reading", "read"],
  resolve: ["Resolved", "Resolving", "resolve"],
  restore: ["Restored", "Restoring", "restore"],
  run: ["Ran", "Running", "run"],
  search: ["Searched", "Searching", "search"],
  send: ["Sent", "Sending", "send"],
  start: ["Started", "Starting", "start"],
  stop: ["Stopped", "Stopping", "stop"],
  update: ["Updated", "Updating", "update"],
  upload: ["Uploaded", "Uploading", "upload"],
  use: ["Used", "Using", "use"],
  write: ["Wrote", "Writing", "write"],
} as const satisfies Record<string, readonly [string, string, string]>;
export type Verb = keyof typeof VERBS;
/** "Read", "Reading", or "Couldn't read". */
export const verbForm = (verb: Verb, tense: PhraseTense = "done") =>
  tense === "running" ? VERBS[verb][1] : tense === "failed" ? `Couldn't ${VERBS[verb][2]}` : VERBS[verb][0];

const OBJECT = 160;
// zeta's own tools (zeta/src/zeta/tools) and achilles' page tools (src/achilles/mcp_server.py) that need no argument
const FIXED: Record<string, [Verb, string]> = {
  agent_output: ["read", "agent output"],
  agent_send: ["send", "a message to an agent"],
  agent_cancel: ["stop", "an agent"],
  task_output: ["read", "background task output"],
  task_input: ["send", "input to a background task"],
  task_kill: ["stop", "a background task"],
  ask_parent: ["ask", "the parent agent"],
  finish: ["finish", "the task"],
  recall_history: ["search", "earlier messages"],
  project: ["read", "project memory"],
  inbox: ["use", "the inbox"],
  mcp_discover: ["lookUp", "MCP tools"],
  request_attention: ["ask", "for your attention"],
  list_attention: ["list", "what waits for you"],
  resolve_attention: ["resolve", "an item that waited for you"],
  code: ["run", "code"],
  session_push: ["upload", "the session"],
  write_page: ["update", "the page"],
  edit_page: ["edit", "the page"],
  render_page: ["check", "how the page looks"],
  inspect_page: ["inspect", "the page"],
  create_tool: ["create", "a page tool"],
  restore_version: ["restore", "an earlier version of the page"],
};
// achilles' own page tools; any other `achilles__` tool is a tool the user's page made, read by its own name
const PAGE_TOOLS = new Set(["write_page", "edit_page", "render_page", "inspect_page", "read_page_file", "create_page", "create_tool", "restore_version"]);

const record = (args: unknown): Record<string, unknown> => args && typeof args === "object" && !Array.isArray(args) ? args as Record<string, unknown> : {};
const string = (value: unknown) => typeof value === "string" && value.trim() ? oneLine(value, OBJECT) : undefined;
const fileName = (path: unknown) => typeof path === "string" && path.trim() ? oneLine(path.replace(/\/+$/, "").split("/").pop() || path, OBJECT) : undefined;
/** `create_issue` or `createIssue` -> "create issue" */
const words = (name: string) => name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").trim().toLowerCase();
const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const host = (url: string) => { try { return new URL(url).host || url; } catch { return url; } };

/** The tool's own name, lower snake case, and its MCP server if it has one; `label` keeps the name's own case. */
export function toolBaseName(name: string): { server?: string; tool: string; label: string } {
  const trimmed = name.trim();
  // zeta names MCP tools `<server>__<tool>`; some hosts add an `mcp__` prefix
  const mcp = /^(?:mcp__)?(.+?)__(.+)$/.exec(trimmed);
  const label = mcp ? mcp[2]! : trimmed;
  return { server: mcp?.[1], tool: label.toLowerCase().replace(/-/g, "_"), label };
}

/** The quiet one-line phrase for a tool call, by zeta's tool name and its arguments, in the tense of the call's state. */
export function toolPhraseParts(name: string, args: unknown, tense: PhraseTense = "done"): ToolPhrase {
  const a = record(args);
  const { server, tool, label } = toolBaseName(name);
  const verb = (key: Verb, rest = "") => `${verbForm(key, tense)}${rest}`;
  const of = (key: Verb, object: string | undefined, rest = "", code = true): ToolPhrase => object ? { verb: verb(key, rest), object, ...(code ? { code } : {}) } : { verb: verb(key, rest) };
  if (server && server !== "achilles") return { verb: verb("use"), object: `${words(label)} (${words(server)})` };
  const known = !server || PAGE_TOOLS.has(tool);
  if (known && FIXED[tool]) return { verb: verb(FIXED[tool][0], ` ${FIXED[tool][1]}`) };
  if (known) switch (tool) {
    // a nonzero exit is not "couldn't run": the command ran and said it failed
    case "bash": { const command = string(a.command ?? a.cmd); const failed = tense === "failed" ? "Command failed:" : verb("run"); return command ? { verb: failed, object: command, code: true } : { verb: failed.replace(/:$/, "") }; }
    case "run_background": return of("start", string(a.command ?? a.cmd), " in the background:");
    case "read": return of("read", fileName(a.path));
    case "edit": return of("edit", fileName(a.path));
    case "write": return of("write", fileName(a.path));
    case "websearch": return of("search", string(a.query) && `"${string(a.query)}"`, string(a.query) ? " the web for" : " the web", false);
    case "fetch": return of("fetch", typeof a.url === "string" ? string(host(a.url)) : undefined);
    case "agent": { const task = string(a.description) || string(a.prompt); return task ? { verb: verb("start", " agent:"), object: task } : { verb: verb("start", " an agent") }; }
    case "agent_status": return { verb: verb("check", a.handle ? " an agent" : " agents") };
    case "todo": return { verb: a.items ? verb("update", " the to-do list") : verb("read", " the to-do list") };
    case "skill": return of("load", string(a.name), " skill");
    case "read_page_file": return of("read", fileName(a.path), " page file");
    case "create_page": { const title = string(a.title); return title ? { verb: verb("create", " page"), object: `"${title}"` } : { verb: verb("create", " a page") }; }
  }
  const named = words(label);
  if (!named) return { verb: verb("use", " a tool") };
  return { verb: tense === "failed" ? `Couldn't ${named}` : sentence(named) };
}

/** The phrase as one line of text: "Read app.ts", "Ran npm install", "Used create issue (github)". */
export function toolPhrase(name: string, args: unknown, tense: PhraseTense = "done"): string {
  const { verb, object } = toolPhraseParts(name, args, tense);
  return object ? `${verb} ${object}` : verb;
}
