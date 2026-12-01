import "../test-dom";
import { afterAll, afterEach, expect, test } from "bun:test";
import { createElement } from "react";
import type { ZetaClient } from "@fulcrum/zeta";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { joinPagesProject, PROJECT_INIT_FEATURE } from "../zeta/project";

// ux-clarity s1d: the chats list and reader in plain words. synthetic chats, projects and paths only.
const { cleanup, render, screen, within } = await import("@testing-library/react");
const { SessionsModule } = await import("./SessionsModule");
const { sessionOwned } = await import("../chat/continuation");

afterEach(() => { cleanup(); history.replaceState(null, "", "/"); });
// happy-dom has no layout: give the virtual timeline's scroll box a viewport
const height = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get() { return this.matches('[data-part="timeline-scroll"]') ? 600 : height?.get?.call(this) ?? 0; } });
afterAll(() => { if (height) Object.defineProperty(HTMLElement.prototype, "clientHeight", height); else Reflect.deleteProperty(HTMLElement.prototype, "clientHeight"); });

const PAGES = "p_pages000";
const OTHER = "p_other000";
const projects = [
  { project_id: PAGES, name: "achilles pages", path: "/synthetic/pages", session_count: 1, memory_count: 0, inbox: { new: 0, claimed: 0, done: 0 } },
  { project_id: OTHER, name: "synthetic-tool", path: "/synthetic/tool", session_count: 1, memory_count: 0, inbox: { new: 0, claimed: 0, done: 0 } },
];
const state = (id: string, status = "idle", children = 0) => ({ session_id: id, status, child_count: children, background_count: 0, attention_open: 0 });
const notFound = () => Promise.reject({ code: -32602, message: "invalid params", data: { code: "session_not_found" } });
const message = { id: "u-1", role: "user", content: [{ type: "text", text: "hello" }], tool_result: null };

type Chat = { id: string; status?: string; history?: () => unknown; agents?: object[]; catalog?: object[] } & Record<string, unknown>;
async function mount(path: string, chats: Chat[], enclosing = false) {
  const by = new Map(chats.map((chat) => [chat.id, chat]));
  const client = {
    features: ["list_sessions_paging", "state_read_v1", "session_history_read_v1", "agent_run_catalog_v1", PROJECT_INIT_FEATURE],
    request: async (method: string, params: { session_id?: string; collection?: string; root_session_id?: string }) => {
      if (method === "project_init") {
        if (enclosing) throw { code: -32602, data: { reason: "inside_project", detail: OTHER } };
        return { data: { project_id: PAGES } };
      }
      if (method === "list_sessions") return { sessions: chats.map(({ id, status: _s, history: _h, agents: _a, catalog: _c, ...rest }) => ({ session_id: id, name: `synthetic ${id}`, project_id: null, ...rest })), next_offset: null };
      if (method === "state_sessions") return { items: chats.map((chat) => state(chat.id, chat.status)), next_cursor: null };
      if (method === "state_session") {
        const chat = by.get(params.session_id!)!;
        return { collection: params.collection, session: state(chat.id, chat.status, chat.agents?.length), items: params.collection === "agents" ? chat.agents ?? [] : [], next_cursor: null };
      }
      if (method === "agent_run_catalog") return { revision: "r-1", data: { items: by.get(params.root_session_id!)?.catalog ?? [] } };
      if (method === "state_projects") return { items: projects, next_cursor: null, as_of_ns: 1 };
      if (method === "status") return { session: null };
      if (method === "session_history_read") return (by.get(params.session_id!)?.history ?? (() => ({ messages: [message], next_cursor: null })))();
      throw new Error(`unexpected ${method}`);
    },
  } as unknown as ZetaClient;
  await joinPagesProject(client, "/synthetic/pages");
  history.replaceState(null, "", path);
  return render(createElement(SessionsModule, { client, connecting: false, retry: () => {}, newChat: () => {}, chats: [], continueSession: async () => null, advertised: () => true }));
}
const row = async (title: string) => (await screen.findByText(title, { selector: ".sessions-rows strong" })).closest("a")!;
const detail = () => document.querySelector<HTMLElement>(".sessions-detail")!;
const sheet = (file: string) => readFileSync(join(import.meta.dir, "..", file), "utf8");

test("M1: no sessions rule paints a hover fill over the primary button, so its text never vanishes", async () => {
  await mount("/sessions/a", [{ id: "a", project_id: PAGES }]);
  const primary = await screen.findByRole("button", { name: "Continue in chat" });
  expect(primary.classList.contains("ui-button-primary")).toBe(true);
  const hovers = sheet("sessions/sessions.css").replace(/\/\*[\s\S]*?\*\//g, "").split("}").map((rule) => rule.split("{")[0]!.trim())
    .filter((selector) => selector.includes(":hover")).flatMap((selector) => selector.split(/,(?![^(]*\))/));
  const painting = hovers.filter((selector) => primary.matches(selector.replace(/:hover/g, "").trim()));
  expect(painting).toEqual([]);
});

test("M2: a chat held elsewhere says Open elsewhere on its own line, never in a column beside the time", async () => {
  await mount("/", [{ id: "held", in_use: true, resident: false, status: "unknown", updated_at: "2026-01-01T10:00:00Z" }]);
  const tag = (await row("synthetic held")).querySelector(".sessions-state")!;
  expect(tag.textContent).toBe("Open elsewhere");
  // the time sits on the title line; the state is in the line below, which spans the row
  const style = document.createElement("style");
  style.textContent = sheet("sessions/sessions.css");
  document.head.appendChild(style);
  try {
    expect(getComputedStyle(tag.closest(".sessions-row > *")!).gridColumn).toBe("1 / -1");
    expect(tag.closest("a")!.querySelector("time")!.closest(".sessions-row > *")!.contains(tag)).toBe(false);
  } finally { style.remove(); }
});

test("M3: a chat of another project is a calm state: its project, the zeta command, the raw error closed; no Try again or Continue", async () => {
  await mount("/sessions/tui", [{ id: "tui", project_id: OTHER, cwd: "/synthetic/tool", in_scope: false, history: notFound }]);
  expect((await row("synthetic tui")).querySelector(".sessions-row-meta")!.textContent).toContain("Other project · open it in Zeta");
  const state = (await screen.findByText("This chat belongs to the synthetic-tool project")).closest(".module-state")!;
  expect(state.getAttribute("data-state")).toBe("empty");
  expect(state.querySelector("code")!.textContent).toBe("cd /synthetic/tool && zeta --resume tui");
  const raw = state.querySelector("details")!;
  expect([raw.open, raw.textContent]).toEqual([false, "Detailsthe transcript is not available"]);
  const buttons = within(detail()).queryAllByRole("button").map((button) => button.textContent);
  expect(buttons.filter((label) => /try again|continue in chat/i.test(label ?? ""))).toEqual([]);
});

test.each([false, true])("M3: a page chat still continues here (inside_project: %s)", async (enclosing) => {
  await mount("/sessions/page", [{ id: "page", project_id: enclosing ? OTHER : PAGES }], enclosing);
  await screen.findByText("hello");
  expect((await row("synthetic page")).textContent).not.toContain("Open it in Zeta");
  expect((await screen.findByRole("button", { name: "Continue in chat" })).hasAttribute("disabled")).toBe(false);
});

test("M3: a chat another window holds says so calmly, and its one next step is to close it there", async () => {
  await mount("/sessions/held", [{ id: "held", in_use: true, resident: false, status: "unknown", project_id: PAGES, history: notFound }]);
  const state = (await screen.findByText("This chat is open in another Zeta window")).closest(".module-state")!;
  expect(state.getAttribute("data-state")).toBe("empty");
  expect(within(detail()).queryByRole("button", { name: "Try again" })).toBeNull();
  expect(screen.getByRole("button", { name: "Continue in chat" }).hasAttribute("disabled")).toBe(true);
  expect(screen.getByText(sessionOwned).textContent).toBe("This chat is open in another Zeta window. Close it there, then try again.");
});

test("M10: a child is named by its task, and a running child of a chat nobody holds reads Stopped, never running", async () => {
  await mount("/sessions/idle", [{ id: "idle", project_id: PAGES,
    agents: [{ run_id: "idle:1", session_id: "idle", profile: "worker", status: "running" }, { run_id: "idle:2", session_id: "idle", profile: "reviewer", status: "finished" }],
    catalog: [{ run_id: "idle:1", agent_type: "worker", description: "worker: fix the synthetic form" }] }]);
  (await screen.findByRole("button", { name: "Details" })).click();
  const children = (await screen.findByText("Child agents", { selector: "dt" })).nextElementSibling as HTMLElement;
  const items = async () => [...(await within(children).findAllByRole("listitem"))].map((item) => item.textContent);
  expect(await items()).toEqual(["fix the synthetic form · Stopped (Zeta is not running this chat)", "Reviewer · Done"]);
  expect(children.textContent).not.toMatch(/running\b(?! this)/i);
});

test("#423 minor 2: Needs you names the newest pending approval", async () => {
  const ask = (id: string, command: string) => ({ id, name: "bash", arguments: { command } });
  const rows = [
    message,
    { id: "a-1", role: "assistant", content: [{ type: "tool_use", tool_call: ask("c-1", "synthetic old") }], tool_result: null },
    { event: "approval_request", request_id: "r-1", tool_call: ask("c-1", "synthetic old"), delegated: false },
    { id: "a-2", role: "assistant", content: [{ type: "tool_use", tool_call: ask("c-2", "synthetic new") }], tool_result: null },
    { event: "approval_request", request_id: "r-2", tool_call: ask("c-2", "synthetic new"), delegated: false },
  ];
  await mount("/sessions/ask", [{ id: "ask", status: "approval", project_id: PAGES, history: () => ({ messages: rows, next_cursor: null }) }]);
  await screen.findByText("hello");
  expect((await screen.findByText(/^Needs you:/, { selector: ".sessions-needs" })).textContent).toBe("Needs you: Approve “synthetic new”");
});
