import "../test-dom";
import { afterEach, expect, test } from "bun:test";
import { createElement } from "react";
import type { ZetaClient } from "@fulcrum/zeta";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// after test-dom: React must see the registered DOM.
const { cleanup, render, screen, within } = await import("@testing-library/react");
const { SessionsModule } = await import("./SessionsModule");
const { sessionOwned } = await import("../chat/continuation");

const realFetch = globalThis.fetch;
afterEach(() => { cleanup(); history.replaceState(null, "", "/"); globalThis.fetch = realFetch; });

/** answers achilles' never-sent read; `settle` lets that answer render */
function unsentRead(reply: () => Response) {
  globalThis.fetch = (async (url: string) => {
    if (url !== "/api/chats/unsent") throw new Error(`unexpected fetch ${url}`);
    return reply();
  }) as unknown as typeof fetch;
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const catalogTitles = () => [...screen.getByRole("region", { name: "session catalog" }).querySelectorAll(".sessions-rows strong")].map((node) => node.textContent);

const state = (id: string, open: number, status = "idle") => ({ session_id: id, status, child_count: 0, background_count: 0, attention_open: open });
function mount(open: Record<string, number>, path = "/", extra: Record<string, object> = {}, continueSession = async (_id: string) => null, status: Record<string, string> = {}) {
  const ids = Object.keys(open);
  const client = {
    features: ["list_sessions_paging", "state_read_v1"],
    request: async (method: string, params: { session_id?: string; collection?: string }) => {
      if (method === "list_sessions") return { sessions: ids.map((id) => ({ session_id: id, name: `synthetic ${id}`, project_id: null, ...extra[id] })), next_offset: null };
      if (method === "state_sessions") return { items: ids.map((id) => state(id, open[id]!, status[id])), next_cursor: null };
      if (method === "state_session") return { collection: params.collection, session: state(params.session_id!, open[params.session_id!]!, status[params.session_id!]), items: [], next_cursor: null };
      if (method === "status") return { session: null };
      throw new Error(`unexpected ${method}`);
    },
  } as unknown as ZetaClient;
  history.replaceState(null, "", path);
  return render(createElement(SessionsModule, { client, connecting: false, retry: () => {}, newChat: () => {}, chats: [], continueSession, advertised: () => true }));
}

/** opens Details (closed by default), then the value beside `label` */
const field = async (label: string) => {
  const toggle = await screen.findByRole("button", { name: "Details" });
  if (toggle.getAttribute("aria-expanded") !== "true") toggle.click();
  return (await screen.findByText(label, { selector: "dt" })).nextElementSibling as HTMLElement;
};

test("detail: zero open attention is not listed, more than zero links to the attention place", async () => {
  mount({ none: 0, some: 3 }, "/sessions/none");
  await field("Session id");
  expect(screen.queryByText("Attention", { selector: "dt" })).toBeNull();
  cleanup();
  mount({ none: 0, some: 3 }, "/sessions/some");
  const link = within(await field("Attention")).getByRole("link", { name: "3 open" });
  expect(link.getAttribute("href")).toBe("/sessions/some/attention");
});

test("catalog rows show an open attention count only when it is above zero", async () => {
  mount({ none: 0, one: 1, some: 3 });
  const row = async (id: string) => (await screen.findByText(`synthetic ${id}`)).closest("a")!;
  expect((await row("some")).textContent).toContain("3 open decisions");
  expect((await row("one")).textContent).toContain("1 open decision");
  expect((await row("one")).textContent).not.toContain("decisions");
  expect((await row("none")).textContent).not.toContain("open");
});

test("continue in chat stays enabled for a session in this zeta's reconnect grace", async () => {
  const continued: string[] = [];
  mount({ grace: 0 }, "/sessions/grace", { grace: { in_use: true, resident: true } }, async (id) => { continued.push(id); return null; });
  const button = await screen.findByRole("button", { name: "Continue in chat" });
  expect([button.hasAttribute("disabled"), screen.queryByText(sessionOwned)]).toEqual([false, null]);
  button.click();
  expect(continued).toEqual(["grace"]);
});

test("a session held by another process keeps the owned notice", async () => {
  mount({ other: 0 }, "/sessions/other", { other: { in_use: true, resident: false } });
  const button = await screen.findByRole("button", { name: "Continue in chat" });
  expect([button.hasAttribute("disabled"), !!(await screen.findByText(sessionOwned))]).toEqual([true, true]);
});

test("a session another zeta process holds reads open elsewhere, never running", async () => {
  // zeta f5efa62d reports "unknown" for an idle tui or serve holder; achilles must not guess "running"
  mount({ held: 0, free: 0 }, "/", { held: { in_use: true, resident: false } }, undefined, { held: "unknown", free: "unknown" });
  const row = async (id: string) => (await screen.findByText(`synthetic ${id}`)).closest("a")!.querySelector(".sessions-state")!;
  const held = await row("held");
  expect([held.textContent, held.getAttribute("title"), held.getAttribute("data-status")])
    .toEqual(["Open in another window", "held by another zeta process (tui or serve)", "elsewhere"]);
  expect((await row("free")).textContent).toBe("Unknown");
  expect(screen.getByRole("region", { name: "session catalog" }).textContent).not.toContain("running");
  cleanup();
  mount({ held: 0 }, "/sessions/held", { held: { in_use: true, resident: false } }, undefined, { held: "unknown" });
  const tag = (await screen.findByText("Open in another window", { selector: ".sessions-title .sessions-state" }));
  expect(tag.getAttribute("title")).toBe("held by another zeta process (tui or serve)");
  expect(screen.queryByText(/running|working/i)).toBeNull();
});

test("a never-sent achilles chat is hidden from the catalog", async () => {
  unsentRead(() => Response.json({ session_ids: ["draft"] }));
  mount({ sent: 0, draft: 0 });
  await screen.findByText("synthetic sent");
  await settle();
  expect(catalogTitles()).toEqual(["synthetic sent"]);
});

test("the selected never-sent chat stays listed while other never-sent chats hide", async () => {
  unsentRead(() => Response.json({ session_ids: ["draft", "other"] }));
  mount({ sent: 0, draft: 0, other: 0 }, "/sessions/draft");
  await screen.findByText("synthetic sent");
  await settle();
  expect(catalogTitles().sort()).toEqual(["synthetic draft", "synthetic sent"]);
});

test("a never-sent id that has a first message stays listed", async () => {
  // achilles missed the first-message record, or the first send came from the zeta tui
  unsentRead(() => Response.json({ session_ids: ["draft", "typed"] }));
  mount({ sent: 0, draft: 0, typed: 0 }, "/", { typed: { name: null, first_message_preview: "synthetic typed" } });
  await screen.findByText("synthetic sent");
  await settle();
  expect(catalogTitles().sort()).toEqual(["synthetic sent", "synthetic typed"]);
});

test("a failed never-sent read hides nothing", async () => {
  unsentRead(() => new Response("down", { status: 500 }));
  mount({ sent: 0, draft: 0 });
  await screen.findByText("synthetic sent");
  await settle();
  expect(catalogTitles().sort()).toEqual(["synthetic draft", "synthetic sent"]);
});

test("a session with no name and no first message is labelled, not shown by its bare id", async () => {
  mount({ "0123456789abcdef": 0 }, "/", { "0123456789abcdef": { name: null } });
  await screen.findByRole("region", { name: "session catalog" });
  expect(catalogTitles()).toEqual(["untitled · 01234567"]);
});

test("a running background task of an achilles chat links to that chat, the only place that can cancel it", async () => {
  const items = (id: string) => [{ task_id: `${id}-task`, session_id: id, kind: "run_background", status: "running", started_ns: null, ended_ns: null, summary: null }];
  const client = {
    features: ["list_sessions_paging", "state_read_v1"],
    request: async (method: string, params: { session_id?: string; collection?: string }) => {
      if (method === "list_sessions") return { sessions: ["mine", "other"].map((id) => ({ session_id: id, name: `synthetic ${id}`, project_id: null })), next_offset: null };
      if (method === "state_sessions") return { items: ["mine", "other"].map((id) => ({ ...state(id, 0), background_count: 1 })), next_cursor: null };
      if (method === "state_session") return { collection: params.collection, session: { ...state(params.session_id!, 0), background_count: 1 },
        items: params.collection === "background_tasks" ? items(params.session_id!) : [], next_cursor: null };
      if (method === "status") return { session: null };
      throw new Error(`unexpected ${method}`);
    },
  } as unknown as ZetaClient;
  const chat = { session_id: "mine", purpose: "chat", page_id: "page", page_route: "/fixture", page_title: "fixture", title: "mine", last_state: "idle", created_at: "2026-01-01", updated_at: "2026-01-01" } as const;
  const shown = (path: string) => {
    history.replaceState(null, "", path);
    return render(createElement(SessionsModule, { client, connecting: false, retry: () => {}, newChat: () => {}, chats: [chat], continueSession: async () => null, advertised: () => true }));
  };
  shown("/sessions/mine");
  const tasks = await field("Background tasks");
  await within(tasks).findByText(/run_background · running/);
  expect(within(tasks).getByRole("link", { name: "Open the chat to cancel" }).getAttribute("href")).toBe("/fixture?chat=mine");
  cleanup();
  // a session no achilles chat holds has no chat to open
  shown("/sessions/other");
  const other = await field("Background tasks");
  await within(other).findByText(/run_background · running/);
  expect(within(other).queryByRole("link")).toBeNull();
});

// ux-clarity s1: the session page reads like a chat. synthetic session in a synthetic project.
const PROJECT = "p_0123abcd";
const call = { id: "c-1", name: "read_file", arguments: { path: "notes.md" } };
const historyRows = [
  { id: "u-1", role: "user", content: [{ type: "text", text: "hello" }], tool_result: null },
  { id: "a-1", role: "assistant", content: [{ type: "text", text: "**bold**" }, { type: "tool_use", tool_call: call }], tool_result: null },
  { id: "t-1", role: "tool", content: [], tool_result: { tool_call_id: "c-1", content: "synthetic file body", is_error: false } },
];
function mountChat(path: string, session: Record<string, unknown> = {}, readHistory: () => unknown = () => ({ messages: historyRows, next_cursor: null })) {
  const client = {
    features: ["list_sessions_paging", "state_read_v1", "session_history_read_v1"],
    request: async (method: string, params: { session_id?: string; collection?: string }) => {
      if (method === "list_sessions") return { sessions: [{ session_id: "s-1", name: "synthetic chat", project_id: PROJECT, cwd: "/synthetic/work", created_at: "2026-01-01T10:00:00Z", updated_at: "2026-01-01T11:00:00Z", ...session }], next_offset: null };
      if (method === "state_sessions") return { items: [state("s-1", 0)], next_cursor: null };
      if (method === "state_session") return { collection: params.collection, session: state("s-1", 0), items: [], next_cursor: null };
      if (method === "state_projects") return { items: [{ project_id: PROJECT, name: "zeta", path: "/synthetic/zeta", session_count: 1, memory_count: 0, inbox: { new: 0, claimed: 0, done: 0 } }], next_cursor: null, as_of_ns: 1 };
      if (method === "status") return { session: null };
      if (method === "session_history_read") return readHistory();
      throw new Error(`unexpected ${method}`);
    },
  } as unknown as ZetaClient;
  history.replaceState(null, "", path);
  return render(createElement(SessionsModule, { client, connecting: false, retry: () => {}, newChat: () => {}, chats: [], continueSession: async () => null, advertised: () => true }));
}
const detailPane = () => screen.getByRole("region", { name: "session detail" });
// happy-dom has no layout: give the virtual timeline's scroll box a viewport
const clientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
const withViewport = async (run: () => Promise<void>) => {
  Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get() { return this.matches('[data-part="timeline-scroll"]') ? 600 : clientHeight?.get?.call(this) ?? 0; } });
  try { await run(); } finally {
    if (clientHeight) Object.defineProperty(HTMLElement.prototype, "clientHeight", clientHeight); else Reflect.deleteProperty(HTMLElement.prototype, "clientHeight");
  }
};

test("the session page shows the transcript without a click: markdown rendered, a tool call as one collapsed row", () => withViewport(async () => {
  mountChat("/sessions/s-1");
  const bold = await screen.findByText("bold", { selector: "strong" });
  expect(detailPane().contains(bold)).toBe(true);
  const tools = detailPane().querySelectorAll(".compact-tool");
  expect(tools.length).toBe(1);
  expect((tools[0] as HTMLDetailsElement).open).toBe(false);
  expect(detailPane().textContent).not.toContain("synthetic file body");
}));

test("the summary names the project, never its id, and the plain state; ids and paths wait behind Details", () => withViewport(async () => {
  mountChat("/sessions/s-1");
  const meta = await screen.findByText(/zeta · started/);
  expect(meta.textContent).toMatch(/zeta · started .+ · last active .+ ago · Idle/);
  await screen.findByText("hello");
  expect(detailPane().textContent).not.toMatch(/p_[0-9a-f]{8}/);
  expect(screen.queryByText("session id")).toBeNull();
  expect(screen.queryByText("/synthetic/work")).toBeNull();
  const toggle = screen.getByRole("button", { name: "Details" });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  toggle.click();
  expect(await screen.findByText("Session id", { selector: "dt" })).toBeTruthy();
  expect(screen.getByText("/synthetic/work")).toBeTruthy();
  expect(screen.getByText(PROJECT)).toBeTruthy();
}));

test("a session in no project says No project", async () => {
  mountChat("/sessions/s-1", { project_id: null });
  expect((await screen.findByText(/^No project · started/)).textContent).not.toMatch(/p_[0-9a-f]{8}/);
});

test("the old transcript link lands on the session page with the transcript shown", () => withViewport(async () => {
  mountChat("/sessions/s-1/transcript");
  expect(location.pathname).toBe("/sessions/s-1");
  await screen.findByText("hello");
  expect(screen.getByRole("region", { name: "session detail" }).contains(screen.getByText("hello"))).toBe(true);
}));

test("a title that starts with markdown shows as plain words", async () => {
  mountChat("/sessions/s-1", { name: "# Orchestrate You are **the** lead" });
  const heading = await screen.findByText(/Orchestrate/, { selector: ".sessions-title h2" });
  expect(heading.textContent).toBe("Orchestrate You are the lead");
});

test("a listed chat zeta cannot read says so in plain words with a next-step button; the raw error waits behind Details", async () => {
  mountChat("/sessions/s-1", {}, () => Promise.reject({ code: -32602, message: "invalid params", data: { code: "session_not_found" } }));
  expect(await screen.findByText("This chat can't be opened here.")).toBeTruthy();
  expect(screen.getByText("Zeta lists this chat but could not read its messages here.")).toBeTruthy();
  // the next step is a button: this chat can continue, so the unreadable state offers that action too
  const unreadable = detailPane().querySelector(".sessions-history")!;
  expect(within(unreadable as HTMLElement).getByRole("button", { name: "Continue in chat" })).toBeTruthy();
  expect(detailPane().textContent).not.toContain("the transcript is not available");
  expect((await field("Transcript error")).textContent).toBe("the transcript is not available");
});

// the real sheets, so the test reads the cascade the browser applies (happy-dom resolves media queries)
const happyDOM = (window as unknown as { happyDOM: { setViewport(size: { width: number; height: number }): void } }).happyDOM;
test.each([[1440, 900], [390, 844]])("at %ipx the transcript fills the detail pane: a flex column down to a flex:1, min-height:0 scroll host", (width, height) => withViewport(async () => {
  const sheets = ["tokens.css", "sessions/sessions.css", "chat/transcript.css"].map((file) => {
    const style = document.createElement("style");
    style.textContent = readFileSync(join(import.meta.dir, "..", file), "utf8");
    return document.head.appendChild(style);
  });
  const size = { width: innerWidth, height: innerHeight };
  happyDOM.setViewport({ width, height });
  try {
    mountChat("/sessions/s-1");
    await screen.findByText("hello");
    const chain = [".sessions-split", ".sessions-detail", ".sessions-history", ".sessions-timeline"].map((selector) => getComputedStyle(document.querySelector(selector)!));
    // the split is the frame's flex child; each step below passes a definite height to the next
    expect(chain.slice(1).map((style) => [style.display, style.flexDirection])).toEqual(Array(3).fill(["flex", "column"]));
    // the history keeps a floor so a tall Details never squeezes it to nothing; the timeline below it may shrink
    expect([chain[1]!.minHeight, chain[3]!.minHeight]).toEqual(["0", "0"]);
    expect(chain.slice(2).map((style) => style.flexGrow)).toEqual(["1", "1"]);
    expect(["grid", "flex"]).toContain(chain[0]!.display);
    const host = getComputedStyle(document.querySelector(".sessions-timeline > .transcript")!);
    expect([host.flexGrow, host.minHeight]).toEqual(["1", "0"]);
  } finally {
    sheets.forEach((style) => style.remove());
    happyDOM.setViewport(size);
  }
}));

test("Load earlier messages at the top reads the next session_history_read page into the same transcript", () => withViewport(async () => {
  const cursors: (string | undefined)[] = [];
  const older = [{ id: "u-0", role: "user", content: [{ type: "text", text: "an older question" }], tool_result: null }];
  const client = {
    features: ["list_sessions_paging", "state_read_v1", "session_history_read_v1"],
    request: async (method: string, params: { session_id?: string; collection?: string; cursor?: string }) => {
      if (method === "list_sessions") return { sessions: [{ session_id: "s-1", name: "synthetic chat", project_id: null }], next_offset: null };
      if (method === "state_sessions") return { items: [state("s-1", 0)], next_cursor: null };
      if (method === "state_session") return { collection: params.collection, session: state("s-1", 0), items: [], next_cursor: null };
      if (method === "state_projects") return { items: [], next_cursor: null, as_of_ns: 1 };
      if (method === "status") return { session: null };
      if (method === "session_history_read") {
        cursors.push(params.cursor);
        return params.cursor === "c-1" ? { messages: older, next_cursor: null } : { messages: historyRows, next_cursor: "c-1" };
      }
      throw new Error(`unexpected ${method}`);
    },
  } as unknown as ZetaClient;
  history.replaceState(null, "", "/sessions/s-1");
  render(createElement(SessionsModule, { client, connecting: false, retry: () => {}, newChat: () => {}, chats: [], continueSession: async () => null, advertised: () => true }));
  await screen.findByText("hello");
  (await screen.findByRole("button", { name: "Load earlier messages" })).click();
  await screen.findByText("an older question");
  expect(screen.getByText("hello")).toBeTruthy();
  expect(cursors).toEqual([undefined, "c-1"]);
  expect(screen.queryByRole("button", { name: "Load earlier messages" })).toBeNull();
}));

test("open attention shows in the summary without opening Details and links to the attention view", async () => {
  mount({ some: 3, none: 0 }, "/sessions/some");
  const link = await screen.findByRole("link", { name: "3 open · Review" });
  expect(screen.getByRole("button", { name: "Details" }).getAttribute("aria-expanded")).toBe("false");
  expect(link.closest(".sessions-title")).toBeTruthy();
  expect(link.getAttribute("href")).toBe("/sessions/some/attention");
  cleanup();
  mount({ some: 3, none: 0 }, "/sessions/none");
  await screen.findByRole("button", { name: "Details" });
  expect(screen.queryByText(/Needs you:/)).toBeNull();
});

// ux-clarity n2: a pending approval is what needs the user, even with no attention item
function mountApproval(open: number, chats: readonly object[] = []) {
  const ask = { id: "c-9", name: "bash", arguments: { command: "npm test" } };
  const rows = [
    { id: "u-1", role: "user", content: [{ type: "text", text: "hello" }], tool_result: null },
    { id: "a-1", role: "assistant", content: [{ type: "tool_use", tool_call: ask }], tool_result: null },
    { event: "approval_request", request_id: "r-1", tool_call: ask, delegated: false },
  ];
  const client = {
    features: ["list_sessions_paging", "state_read_v1", "session_history_read_v1"],
    request: async (method: string, params: { session_id?: string; collection?: string }) => {
      if (method === "list_sessions") return { sessions: [{ session_id: "s-1", name: "synthetic chat", project_id: null }], next_offset: null };
      if (method === "state_sessions") return { items: [state("s-1", open, "approval")], next_cursor: null };
      if (method === "state_session") return { collection: params.collection, session: state("s-1", open, "approval"), items: [], next_cursor: null };
      if (method === "state_projects") return { items: [], next_cursor: null, as_of_ns: 1 };
      if (method === "status") return { session: null };
      if (method === "session_history_read") return { messages: rows, next_cursor: null };
      throw new Error(`unexpected ${method}`);
    },
  } as unknown as ZetaClient;
  history.replaceState(null, "", "/sessions/s-1");
  return render(createElement(SessionsModule, { client, connecting: false, retry: () => {}, newChat: () => {}, chats: chats as never, continueSession: async () => null, advertised: () => true }));
}

test("a pending approval with no attention item gives one Needs you reason, never attention 0", () => withViewport(async () => {
  mountApproval(0);
  const needs = await screen.findByText(/^Needs you:/, { selector: ".sessions-needs" });
  await screen.findByText("hello");
  expect(needs.textContent).toBe("Needs you: Approve “Ran npm test”");
  expect(document.querySelectorAll(".sessions-needs").length).toBe(1);
  await field("Session id");
  expect(screen.queryByText("Attention", { selector: "dt" })).toBeNull();
  expect(detailPane().textContent).not.toMatch(/attention\s*0/i);
}));

test("Needs you stays in the summary while zeta is offline, as plain text", async () => {
  const shown = mount({ some: 3 }, "/sessions/some");
  await screen.findByRole("link", { name: "3 open · Review" });
  const props = { connecting: false, retry: () => {}, newChat: () => {}, chats: [], continueSession: async () => null, advertised: () => true };
  shown.rerender(createElement(SessionsModule, { ...props, client: null }));
  const needs = await screen.findByText(/^Needs you:/, { selector: ".sessions-needs" });
  expect([needs.textContent, within(needs).queryByRole("link")]).toEqual(["Needs you: 3 open", null]);
});

test("the reader says chat, never session, in its help and back link", async () => {
  mount({ child: 0 }, "/sessions/child", { child: { parent_session_id: "parent" } });
  expect((await screen.findByText(/sub-agent/, { selector: ".sessions-help" })).textContent).toBe("This is a sub-agent's chat. Open its parent chat to continue.");
  cleanup();
  mount({ some: 1 }, "/sessions/some/attention");
  expect((await screen.findByRole("link", { name: "← Chat" })).getAttribute("href")).toBe("/sessions/some");
});

test("a title keeps double underscores inside words", async () => {
  mount({ a: 0 }, "/", { a: { name: "fix __init__ import" } });
  await screen.findByRole("region", { name: "session catalog" });
  expect(catalogTitles()).toEqual(["fix __init__ import"]);
});

test("Load earlier messages keeps the reader's place at the message that was on top", () => withViewport(async () => {
  const message = (n: number) => ({ id: `m-${n}`, role: "user", content: [{ type: "text", text: `synthetic message ${n}` }], tool_result: null });
  const page = (from: number) => Array.from({ length: 40 }, (_, i) => message(from + i));
  const client = {
    features: ["list_sessions_paging", "state_read_v1", "session_history_read_v1"],
    request: async (method: string, params: { session_id?: string; collection?: string; cursor?: string }) => {
      if (method === "list_sessions") return { sessions: [{ session_id: "s-1", name: "synthetic chat", project_id: null }], next_offset: null };
      if (method === "state_sessions") return { items: [state("s-1", 0)], next_cursor: null };
      if (method === "state_session") return { collection: params.collection, session: state("s-1", 0), items: [], next_cursor: null };
      if (method === "state_projects") return { items: [], next_cursor: null, as_of_ns: 1 };
      if (method === "status") return { session: null };
      if (method === "session_history_read") return params.cursor === "c-1" ? { messages: page(0), next_cursor: null } : { messages: page(40), next_cursor: "c-1" };
      throw new Error(`unexpected ${method}`);
    },
  } as unknown as ZetaClient;
  history.replaceState(null, "", "/sessions/s-1");
  render(createElement(SessionsModule, { client, connecting: false, retry: () => {}, newChat: () => {}, chats: [], continueSession: async () => null, advertised: () => true }));
  const shown = () => [...document.querySelector(".sessions-timeline")!.textContent!.matchAll(/synthetic message (\d+)/g)].map((match) => Number(match[1]));
  await screen.findByText(/synthetic message 79$/);
  (await screen.findByRole("button", { name: "Load earlier messages" })).click();
  // the older page has no cursor: its button goes away once the page is read
  for (let wait = 0; wait < 50 && screen.queryByRole("button", { name: "Load earlier messages" }); wait++) await settle();
  await settle();
  // the old top row (40) stays in view; the newest row (79), where a fresh read opens, is far below it
  expect([shown().includes(40), shown().includes(79)]).toEqual([true, false]);
}));

test("a pending approval in an achilles chat links to that chat, the only place that can answer it", async () => {
  mountApproval(0, [{ session_id: "s-1", purpose: "chat", page_id: "page", page_route: "/fixture", page_title: "fixture", title: "synthetic chat", last_state: "approval", created_at: "2026-01-01", updated_at: "2026-01-01" }]);
  const needs = await screen.findByText(/^Needs you:/, { selector: ".sessions-needs" });
  expect(within(needs).getByRole("link", { name: "Open in chat" }).getAttribute("href")).toBe("/fixture?chat=s-1");
});
