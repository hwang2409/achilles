import { oneLine } from "./ToolSummary";

/** A tool call in plain words: a verb, then what it acted on. `code` marks an object that is a command, file, or host. */
export type ToolPhrase = { verb: string; object?: string; code?: boolean };

const OBJECT = 160;
// zeta's own tools (zeta/src/zeta/tools) and achilles' page tools (src/achilles/mcp_server.py) that need no argument
const FIXED: Record<string, string> = {
  agent_output: "Read agent output",
  agent_send: "Sent a message to an agent",
  agent_cancel: "Stopped an agent",
  task_output: "Read background task output",
  task_input: "Sent input to a background task",
  task_kill: "Stopped a background task",
  ask_parent: "Asked the parent agent",
  finish: "Finished the task",
  recall_history: "Searched earlier messages",
  project: "Read project memory",
  inbox: "Used the inbox",
  mcp_discover: "Looked up MCP tools",
  request_attention: "Asked for your attention",
  list_attention: "Listed what waits for you",
  resolve_attention: "Resolved an item that waited for you",
  code: "Ran code",
  session_push: "Uploaded the session",
  write_page: "Updated the page",
  edit_page: "Edited the page",
  render_page: "Checked how the page looks",
  inspect_page: "Inspected the page",
  create_tool: "Created a page tool",
  restore_version: "Restored an earlier version of the page",
};

const record = (args: unknown): Record<string, unknown> => args && typeof args === "object" && !Array.isArray(args) ? args as Record<string, unknown> : {};
const string = (value: unknown) => typeof value === "string" && value.trim() ? oneLine(value, OBJECT) : undefined;
const fileName = (path: unknown) => typeof path === "string" && path.trim() ? oneLine(path.replace(/\/+$/, "").split("/").pop() || path, OBJECT) : undefined;
/** `create_issue` or `createIssue` -> "create issue" */
const words = (name: string) => name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").trim().toLowerCase();
const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const host = (url: string) => { try { return new URL(url).host || url; } catch { return url; } };
const of = (verb: string, object: string | undefined, code = false): ToolPhrase => object ? { verb, object, ...(code ? { code } : {}) } : { verb };

/** The tool's own name, lower snake case, and its MCP server if it has one. */
export function toolBaseName(name: string): { server?: string; tool: string } {
  const trimmed = name.trim();
  // zeta names MCP tools `<server>__<tool>`; some hosts add an `mcp__` prefix
  const mcp = /^(?:mcp__)?(.+?)__(.+)$/.exec(trimmed);
  return { server: mcp?.[1], tool: (mcp ? mcp[2]! : trimmed).toLowerCase().replace(/-/g, "_") };
}

/** The quiet one-line phrase for a tool call, by zeta's tool name and its arguments. */
export function toolPhraseParts(name: string, args: unknown): ToolPhrase {
  const a = record(args);
  const { server, tool } = toolBaseName(name);
  if (server && server !== "achilles") return { verb: "Used", object: `${words(tool)} (${words(server)})` };
  if (FIXED[tool]) return { verb: FIXED[tool] };
  switch (tool) {
    case "bash": return of("Ran", string(a.command ?? a.cmd), true);
    case "run_background": return of("Started in the background:", string(a.command ?? a.cmd), true);
    case "read": return of("Read", fileName(a.path), true);
    case "edit": return of("Edited", fileName(a.path), true);
    case "write": return of("Wrote", fileName(a.path), true);
    case "websearch": { const query = string(a.query); return query ? { verb: "Searched the web for", object: `"${query}"` } : { verb: "Searched the web" }; }
    case "fetch": return of("Fetched", typeof a.url === "string" ? string(host(a.url)) : undefined, true);
    case "agent": return string(a.description ?? a.prompt) ? { verb: "Started agent:", object: string(a.description ?? a.prompt) } : { verb: "Started an agent" };
    case "agent_status": return { verb: a.handle ? "Checked an agent" : "Checked agents" };
    case "todo": return { verb: a.items ? "Updated the to-do list" : "Read the to-do list" };
    case "skill": return of("Loaded skill", string(a.name), true);
    case "read_page_file": return of("Read page file", fileName(a.path), true);
    case "create_page": { const title = string(a.title); return title ? { verb: "Created page", object: `"${title}"` } : { verb: "Created a page" }; }
  }
  return { verb: sentence(words(tool)) || "Used a tool" };
}

/** The phrase as one line of text: "Read app.ts", "Ran npm install", "Used create issue (github)". */
export function toolPhrase(name: string, args: unknown): string {
  const { verb, object } = toolPhraseParts(name, args);
  return object ? `${verb} ${object}` : verb;
}
