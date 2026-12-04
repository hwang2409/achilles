import "../test-dom";
// @ts-expect-error Bun supplies this module at test time; the web project does not install Bun types.
import { afterEach, expect, test } from "bun:test";
import React, { act } from "react";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup, render } from "@testing-library/react";
import { createRunStore, type RunEvent } from "@fulcrum/core";
import { RunProvider, Timeline } from "@fulcrum/react";
import { fromZetaEvent, fromZetaHistory } from "@fulcrum/zeta";
import { ToolDisclosure } from "./CompactTool";
import { renderers } from "./renderers";
import { toolState } from "./toolRowState";

afterEach(cleanup);

// The one table for "a tool row differs live vs replay": the same chat fed as live zeta events (all at once, and one
// event at a time with a frame after each) and as zeta history (a reload: rows, then the status event fulcrum's join
// adds) must show the same rows through the chat's renderers. toolRowState.ts owns every rule; a new shape is a row here.

type Call = { id: string; name: string; arguments: Record<string, unknown> };
type Result = { content: string; is_error?: boolean; is_canceled?: boolean; structured_content?: Record<string, unknown> };
type Calls = { call: Call; result?: Result; approval?: "deny" }[];
type Step =
  | { text?: string; thinking?: { text: string; signature?: string }; redacted?: boolean; empty?: "text" | "none"; stream?: string; calls: Calls }
  | { notification: Record<string, unknown>; text: string };
type Chat = { live: unknown[]; history: unknown[]; running: boolean };

// a user message, then assistant turns (each: its content, then its calls), as zeta sends them live and stores them
function chat(steps: Step[], end: "done" | "stopped" | "running" = "done"): Chat {
  const live: unknown[] = [{ event: "agent_start", data: {} }, { event: "user_message", data: {}, message_id: "u", text: "go", mode: "send" }];
  const history: unknown[] = [{ id: "u", role: "user", content: [{ type: "text", text: "go" }], tool_result: null }];
  steps.forEach((step, index) => {
    if ("notification" in step) {
      live.push({ event: "task_exit_notification", data: step.notification });
      history.push({ id: `n${index}`, role: "system", content: [{ type: "text", text: step.text }], tool_result: null, notification: step.notification });
      return;
    }
    const content: unknown[] = [];
    if (step.empty === "text") content.push({ type: "text", text: "" });
    if (step.thinking) content.push({ type: "thinking", ...step.thinking });
    if (step.redacted) content.push({ type: "redacted_thinking", data: "opaque" });
    if (step.text) content.push({ type: "text", text: step.text });
    for (const { call } of step.calls) content.push({ type: "tool_use", tool_call: call });
    live.push({ event: "turn_start", data: { turn: index + 1 } }, { event: "message_start", data: {} });
    if (step.stream !== undefined) live.push({ event: "assistant_delta", data: { message_id: `m${index}` }, delta: step.stream, kind: "text" });
    live.push({ event: "assistant_message", data: { message_id: `m${index}` }, message: { role: "assistant", content } });
    history.push({ id: `m${index}`, role: "assistant", content, tool_result: null });
    for (const { call, result, approval } of step.calls) {
      if (approval) {
        const request = { request_id: `q-${call.id}`, tool_call: call, delegated: false };
        live.push({ event: "approval_request", data: {}, ...request }, { event: "approval_end", request_id: request.request_id, tool_call: call, data: { decision: approval } });
        history.push({ id: `qa-${call.id}`, role: "system", event: "approval_request", ...request }, { id: `qe-${call.id}`, role: "system", event: "approval_end", request_id: request.request_id, tool_call: call, data: { decision: approval } });
      } else live.push({ event: "tool_start", tool_call: call, data: {} });
      if (!result) continue;
      const toolResult = { tool_call_id: call.id, is_error: false, ...result };
      // zeta sends no tool_end for a call it cancels on stop; its history keeps the canceled result
      if (!result.is_canceled) live.push({ event: "tool_end", tool_call: call, tool_result: toolResult, data: {} });
      const { structured_content: _live, ...stored } = toolResult;
      history.push({ id: `r-${call.id}`, role: "tool", content: [{ type: "text", text: result.content }], tool_result: stored });
    }
    if (end !== "running" || index < steps.length - 1) live.push({ event: "turn_end", data: { turn: index + 1 } });
  });
  if (end !== "running") live.push({ event: "agent_end", data: {} });
  return { live, history, running: end === "running" };
}

type Row = { kind: string; empty: boolean; state?: string; text: string; word?: string; error?: string };
// what a reader sees of each top-level part of each virtual row
function rowsOf(container: HTMLElement): Row[] {
  return [...container.querySelectorAll<HTMLElement>("[data-virtual-id]")].flatMap((virtual) => [...virtual.children].map((part) => {
    const tool = part.matches('[data-part="tool"]') ? part : undefined;
    const status = tool?.querySelector(':scope > [data-part="tool-header"] > [data-part="tool-status"]');
    const row: Row = {
      kind: part.getAttribute("data-kind") ?? part.getAttribute("data-part") ?? part.tagName.toLowerCase(),
      empty: part.matches('[data-part="row-empty"]') || (part as HTMLElement).hidden,
      text: ((tool ? tool.querySelector(':scope > [data-part="tool-header"] > [data-part="tool-phrase"]') : part)?.textContent ?? "").replace(/\s+/g, " ").trim(),
    };
    if (tool?.getAttribute("data-state")) row.state = tool.getAttribute("data-state")!;
    if (status?.textContent) row.word = status.textContent;
    const error = tool?.querySelector(':scope > [data-part="tool-header"] > .compact-tool-error')?.textContent;
    if (error) row.error = error;
    return row;
  }));
}

const CWD = "/w";
async function mount(events: readonly RunEvent[], oneAtATime: boolean) {
  const store = createRunStore((job) => job());
  if (!oneAtATime) for (const event of events) store.dispatch(event);
  const height = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
  Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get() { return this.matches('[data-part="timeline-scroll"]') ? 4000 : height?.get?.call(this) ?? 0; } });
  const frame = () => act(async () => { await new Promise((resolve) => requestAnimationFrame(resolve)); });
  try {
    const { container, unmount } = render(<RunProvider store={store}><ToolDisclosure sessionId="s" cwd={CWD}><Timeline className="transcript" virtual renderers={renderers} /></ToolDisclosure></RunProvider>);
    await frame();
    if (oneAtATime) for (const event of events) { await act(async () => { store.dispatch(event); }); await frame(); }
    const rows = rowsOf(container);
    unmount();
    return { rows, store };
  } finally {
    if (height) Object.defineProperty(HTMLElement.prototype, "clientHeight", height);
  }
}

async function expectSameRows({ live, history, running }: Chat, expected: Partial<Row>[]) {
  const liveEvents = live.flatMap((event) => fromZetaEvent(event));
  // fulcrum's join adds the session's status after the history rows (session-replay.ts statusEvent)
  const replayEvents = [...fromZetaHistory(history), running ? { type: "run_start" } as RunEvent : { type: "run_end" } as RunEvent];
  const views = { live: await mount(liveEvents, false), "live, one event at a time": await mount(liveEvents, true), replay: await mount(replayEvents, false) };
  const shown = Object.fromEntries(Object.entries(views).map(([name, view]) => [name, view.rows.filter((row) => !row.empty)]));
  const want = expected.map((row) => ({ empty: false, ...row }));
  for (const [name, rows] of Object.entries(shown)) expect({ [name]: rows }).toEqual({ [name]: want as Row[] });
  // the owner gives each call the same row in both stores, not only the same DOM
  const { toolRow } = await import("./toolRowState");
  const tools = (store: ReturnType<typeof createRunStore>) => store.getState().outline.flatMap(({ id }) => {
    const item = store.getItem(id);
    return item?.type === "tool" ? [{ id, row: toolRow(item, CWD) }] : [];
  });
  expect(tools(views.live.store)).toEqual(tools(views.replay.store));
}

const user = { kind: "user", text: "> go" };
const call = (id: string, name: string, args: Record<string, unknown>): Call => ({ id, name, arguments: args });
const bash = (id: string, command: string) => call(id, "bash", { command });
const shell = (stdout: string, stderr: string, exit = 0, hint?: string): Result => ({
  content: `stdout:\n${stdout}\nstderr:\n${stderr}${hint ? `\nhint: ${hint}` : ""}`, is_error: exit !== 0, structured_content: { stdout, stderr, exit_code: exit },
});
const reads = (ids: string[], result?: (id: string) => Result | undefined): Calls =>
  ids.map((id) => ({ call: call(id, "read", { path: `${CWD}/${id}.ts` }), result: result ? result(id) : { content: `contents of ${id}` } }));

test.each([
  ["success", chat([{ calls: [{ call: bash("a", "echo hi"), result: shell("hi\n", "") }] }]),
    [user, { kind: "tool", state: "done", text: "Ran echo hi", word: "Done" }]],
  ["bash exit 1 with stderr", chat([{ calls: [{ call: bash("a", "cat /w/missing.txt"), result: shell("", "cat: /w/missing.txt: No such file or directory\n", 1) }] }]),
    [user, { kind: "tool", state: "failed", text: "Command failed: cat /w/missing.txt", word: "Failed", error: "cat: missing.txt: No such file or directory" }]],
  // the command's normal stdout is never shown as its error
  ["bash exit 1 with stdout only", chat([{ calls: [{ call: bash("a", "ls && false"), result: shell("achilles.sqlite3\npages\n", "", 1) }] }]),
    [user, { kind: "tool", state: "failed", text: "Command failed: ls && false", word: "Failed", error: "The command failed and printed no error." }]],
  ["bash exit 1 with a hint", chat([{ calls: [{ call: bash("a", "grep -q x a.txt"), result: shell("", "", 1, "exit 1 from grep means no match") }] }]),
    [user, { kind: "tool", state: "failed", text: "Command failed: grep -q x a.txt", word: "Failed", error: "exit 1 from grep means no match" }]],
  ["bash timeout", chat([{ calls: [{ call: bash("a", "sleep 99"), result: { content: "[timed out after 5s; process group killed]\nstdout:\n\nstderr:\n", is_error: true, structured_content: { stdout: "", stderr: "", exit_code: -9 } } }] }]),
    [user, { kind: "tool", state: "failed", text: "Command failed: sleep 99", word: "Failed", error: "Timed out after 5 s" }]],
  // live, zeta ends the turn with no tool_end for the call; its history marks the result canceled
  ["user stop mid-call", chat([{ calls: [{ call: bash("a", "sleep 60"), result: { content: "tool execution canceled", is_error: true, is_canceled: true } }] }]),
    [user, { kind: "tool", state: "stopped", text: "Ran sleep 60", word: "Stopped" }]],
  ["denied approval", chat([{ calls: [{ call: bash("a", "rm -rf build"), approval: "deny", result: { content: "denied by the user", is_error: true } }] }]),
    [user, { kind: "tool", state: "denied", text: "Ran rm -rf build", word: "Denied" }]],
  // a denied call in a group is counted by how it ended, never by its verb (ideation-2 S2)
  ["a denied edit in a group", chat([{ calls: [...reads(["a"]), { call: bash("b", "echo hi"), result: shell("hi\n", "") }, { call: bash("c", "true"), result: shell("", "") },
    { call: call("d", "edit", { path: `${CWD}/a.ts`, old_string: "x", new_string: "y" }), approval: "deny", result: { content: "denied by the user", is_error: true } }] }]),
    [user, { kind: "tool-group", state: "denied", text: "Read 1 file, ran 2 commands, 1 denied", word: "Denied" }]],
  ["one of two commands denied", chat([{ calls: [{ call: bash("a", "git status"), result: shell("", "") }, { call: bash("b", "git push"), approval: "deny", result: { content: "denied by the user", is_error: true } }] }]),
    [user, { kind: "tool-group", state: "denied", text: "Ran 1 command, 1 denied", word: "Denied" }]],
  ["running", chat([{ calls: [{ call: bash("a", "sleep 60") }] }], "running"),
    [user, { kind: "tool", state: "running", text: "Running sleep 60", word: "Running" }]],
  ["running group", chat([{ calls: reads(["a", "b", "c"], (id) => id === "c" ? undefined : { content: `contents of ${id}` }) }], "running"),
    [user, { kind: "tool-group", state: "running", text: "Reading 3 files", word: "Running" }]],
  ["fetch 404", chat([{ calls: [{ call: call("a", "fetch", { url: "https://example.com/x" }), result: { content: "request failed: HTTP 404 Not Found", is_error: true } }] }]),
    [user, { kind: "tool", state: "failed", text: "Couldn't fetch example.com", word: "Failed", error: "Page not found (404)" }]],
  ["websearch with a markup body", chat([{ calls: [{ call: call("a", "websearch", { query: "orca" }), result: { content: "failed: search provider served a no-results/challenge page (HTTP 202, body: '<!-- <!DOCTYPE html>", is_error: true } }] }]),
    [user, { kind: "tool", state: "failed", text: 'Couldn\'t search the web for "orca"', word: "Failed", error: "search provider served a no-results/challenge page" }]],
  ["unknown skill", chat([{ calls: [{ call: call("a", "skill", { name: "ponytail" }), result: { content: "unknown skill 'ponytail'; available skills: none", is_error: true } }] }]),
    [user, { kind: "tool", state: "failed", text: "Couldn't load skill ponytail", word: "Failed", error: "unknown skill 'ponytail'" }]],
  ["missing file", chat([{ calls: [{ call: call("a", "read", { path: "/w/src/gone.py" }), result: { content: "could not read file: [Errno 2] No such file or directory: '/private/w/src/gone.py'", is_error: true } }] }]),
    [user, { kind: "tool", state: "failed", text: "Couldn't read gone.py", word: "Failed", error: "File not found: src/gone.py" }]],
  // a compiler line starts with a path: its case is the program's, never sentence case
  ["page tool error that starts with a path", chat([{ calls: [{ call: call("a", "achilles__write_page", { source: "x" }), result: { content: JSON.stringify({ diagnostics: ["src/Page.tsx:1:1: Unexpected token"] }), is_error: true } }] }]),
    [user, { kind: "tool", state: "failed", text: "Couldn't update the page", word: "Failed", error: "src/Page.tsx:1:1: Unexpected token" }]],
  ["page tool error document", chat([{ calls: [{ call: call("a", "achilles__write_page", { source: "x" }), result: { content: JSON.stringify({ code: "build_unavailable", hint: "Fix the syntax error, then write again." }), is_error: true } }] }]),
    [user, { kind: "tool", state: "failed", text: "Couldn't update the page", word: "Failed", error: "Couldn't build the page: Fix the syntax error, then write again." }]],
  // tool-only assistant turns between the calls: live keeps a message with nothing to show, a reload drops it
  ...([
    ["no content", {}],
    ["an empty text block", { empty: "text" }],
    // codex sends encrypted reasoning with no summary as an empty thinking block with a signature
    ["empty thinking with a signature", { thinking: { text: "", signature: "enc" } }],
    ["redacted thinking", { redacted: true }],
    // m4: the message row exists (streamed blank text) before it commits with nothing to show
    ["streamed blank text that commits empty", { stream: " " }],
  ] as [string, Partial<Step>][]).map(([name, turn]) => [`empty assistant message between tools: ${name}`,
    chat(["a", "b", "c", "d"].map((id) => ({ ...turn, calls: reads([id]) }))), [user, { kind: "tool-group", state: "done", text: "Read 4 files", word: "Done" }]] as const),
  ["text between tools (no group)", chat(["a", "b", "c"].map((id, index) => ({ ...(index ? { text: `step ${index}` } : {}), calls: reads([id]) }))),
    [user, { kind: "tool", state: "done", text: "Read a.ts", word: "Done" }, { kind: "message", text: "step 1" }, { kind: "tool", state: "done", text: "Read b.ts", word: "Done" }, { kind: "message", text: "step 2" }, { kind: "tool", state: "done", text: "Read c.ts", word: "Done" }]],
  // S1 strict M7: zeta's note that a background task ended (live it has no text; replayed it is zeta's raw line)
  ["background task finished", chat([{ notification: { kind: "task_exited", origin: "notification", task_id: "task-1edb", headline: "sleep 1; echo done", exit_code: 0, output_tail: "done" }, text: "background task task-1edb exited (0); sleep 1; echo done" }]),
    [user, { kind: "task-exit", state: "done", text: "Background task finished" }]],
  ["background task failed", chat([{ notification: { kind: "task_exited", origin: "notification", task_id: "task-2", headline: "make", exit_code: 2, output_tail: "" }, text: "background task task-2 exited (2); make" }]),
    [user, { kind: "task-exit", state: "failed", text: "Background task failed" }]],
] as [string, Chat, Partial<Row>[]][])("live and replay show the same rows: %s", async (_name: string, input: Chat, expected: Partial<Row>[]) => {
  await expectSameRows(input, expected);
});

test("a background task's command and id show only once its row opens", async () => {
  const { live } = chat([{ notification: { kind: "task_exited", origin: "notification", task_id: "task-1edb", headline: "sleep 1; echo done", exit_code: 0 }, text: "" }]);
  const store = createRunStore((job) => job());
  for (const event of live.flatMap((value) => fromZetaEvent(value))) store.dispatch(event);
  const { container } = render(<RunProvider store={store}><ToolDisclosure sessionId="s"><Timeline className="transcript" renderers={renderers} /></ToolDisclosure></RunProvider>);
  const row = container.querySelector<HTMLDetailsElement>('[data-kind="task-exit"]')!;
  expect(row.querySelector("summary")?.textContent).toBe("Background task finished");
  expect(row.open).toBe(false);
  expect(row.querySelector('[data-part="tool-body"]')?.textContent).toBe("sleep 1; echo donetask task-1edb");
});

// #413 review n1: output that arrives after a call's error result does not make it read as running again
test("a failed call stays failed while later output streams in", () => {
  const store = createRunStore((job) => job());
  const tool = call("a", "bash", { command: "make" });
  store.dispatch({ type: "tool_start", tool_call: tool });
  store.dispatch({ type: "tool_end", tool_call: tool, tool_result: { tool_call_id: "a", content: "boom", is_error: true } });
  store.dispatch({ type: "tool_output", tool_call: tool, output: "late line" });
  const item = store.getItem("tool:a");
  if (item?.type !== "tool") throw new Error("no tool item");
  expect([item.active, toolState(item)]).toEqual([true, "failed"]);
});

// one owner: no other chat file reads the fulcrum fields a tool row's state comes from
test("only toolRowState.ts derives a tool row's state", () => {
  const dir = fileURLToPath(new URL(".", import.meta.url));
  const hits = readdirSync(dir).filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$|-fixture\.tsx$/.test(file) && file !== "toolRowState.ts")
    .flatMap((file) => readFileSync(join(dir, file), "utf8").split("\n").flatMap((line, index) => /item\.active|is_error|\.canceled/.test(line) ? [`${file}:${index + 1}`] : []));
  expect(hits).toEqual([]);
});
