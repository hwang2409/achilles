import "../test-dom";
// @ts-expect-error Bun supplies this module at test time; the web project does not install Bun types.
import { afterAll, afterEach, expect, test } from "bun:test";
import { createRunStore } from "@fulcrum/core";
import { fromZetaEvent, fromZetaHistory } from "@fulcrum/zeta";
import { ApprovalContext } from "./ApprovalActions";
const { act, cleanup, fireEvent, render } = await import("@testing-library/react");
const { ReadOnlyTranscript } = await import("./ReadOnlyTranscript");

// happy-dom has no layout: give the virtual timeline's scroll box a viewport
const height = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get() { return this.matches('[data-part="timeline-scroll"]') ? 600 : height?.get?.call(this) ?? 0; } });
afterAll(() => { if (height) Object.defineProperty(HTMLElement.prototype, "clientHeight", height); else Reflect.deleteProperty(HTMLElement.prototype, "clientHeight"); });
afterEach(() => { cleanup(); document.body.replaceChildren(); });

const call = { id: "c-1", name: "write_file", arguments: { path: "notes.md", content: "synthetic" } };
// synthetic history: a question, an answer with a tool call, and an approval zeta still waits on (with a reason, so
// fulcrum's default approval would draw disabled approve and deny buttons)
const rows = [
  { id: "u-1", role: "user", content: [{ type: "text", text: "hello" }], tool_result: null },
  { id: "a-1", role: "assistant", content: [{ type: "text", text: "**bold**" }, { type: "tool_use", tool_call: call }], tool_result: null },
  { event: "approval_request", request_id: "q-1", tool_call: call, delegated: false, disabled_reason: "approve it in the tab that has this chat" },
];

test("a read-only transcript has no write controls: no branch from here, no approve or deny", async () => {
  const store = createRunStore((flush) => flush());
  for (const event of fromZetaHistory(rows)) store.dispatch(event);
  const ui = render(<div style={{ height: "600px", display: "flex" }}><ReadOnlyTranscript store={store} sessionId="s-1" cwd={null} /></div>);
  await act(async () => {});
  const text = ui.container.textContent ?? "";
  expect(text).toContain("hello");
  expect(ui.container.querySelector("strong")?.textContent).toBe("bold");
  const buttons = [...ui.container.querySelectorAll("button")].map((button) => button.textContent?.toLowerCase() ?? "");
  expect(buttons.filter((label) => /branch|approve|deny|allow/.test(label))).toEqual([]);
  expect(ui.container.querySelector("[data-part=approval-actions]")).toBeNull();
  expect(text.toLowerCase()).toContain("waiting for approval");
  store.dispose();
});

test("only the fixed hosted transcript labels the stored relay turn, live and on replay", async () => {
  const store = createRunStore((flush) => flush());
  const replay = createRunStore((flush) => flush());
  const sender = (project: string) => ({ sender: { project } });
  const first = "test-relay/test-project/test-a";
  const second = "test-relay/test-project/test-b";
  const cause = [null, { kind: "project_inbox", messages: null }, {
    kind: "project_inbox", messages: [sender(first), null, sender("local-project"), sender(second), sender(first), sender("https://example.invalid")],
  }];
  const start = { event: "turn_start", data: { turn: 1, turn_id: "relay-turn", cause } };
  const reply = { role: "assistant", content: [{ type: "text", text: "synthetic relay reply" }] };
  const browserStart = { event: "turn_start", data: { turn: 1, turn_id: "browser-turn", cause: null } };
  const browserReply = { role: "assistant", content: [{ type: "text", text: "synthetic browser reply" }] };
  const end = { event: "turn_end", data: start.data };
  const fixed = { showRelaySenders: true };
  const transcript = (view: typeof store, hosted = fixed) => <div style={{ height: "600px", display: "flex" }}>
    <ReadOnlyTranscript store={view} sessionId="s-1" cwd={null} {...hosted} />
  </div>;
  const ui = render(transcript(store));
  try {
    await act(async () => {
      for (const wire of [start, { event: "assistant_message", message: reply }, end, browserStart, { event: "assistant_message", message: browserReply }]) {
        for (const event of fromZetaEvent(wire)) store.dispatch(event);
      }
    });
    const labels = () => [...ui.container.querySelectorAll('[data-part="turn-presentation"]')].map((label) => [label.getAttribute("data-turn-id"), label.textContent]);
    const expected = [["relay-turn", `Started by ${first}, ${second}`]];
    expect(labels()).toEqual(expected);

    for (const event of fromZetaHistory([start, { id: "reply", ...reply }, browserStart, { id: "browser-reply", ...browserReply }])) replay.dispatch(event);
    ui.rerender(transcript(replay));
    await act(async () => {});
    expect(labels()).toEqual(expected);

    ui.rerender(transcript(replay, { showRelaySenders: false }));
    expect(labels()).toEqual([]);
  } finally {
    ui.unmount();
    store.dispose();
    replay.dispose();
  }
});

// a file edit's approval crashed its row (ux batch 6, blocker 1): its summary read a wire diff as stored text
test.each([
  ["edit", { path: "/w/tests/a.py", old_string: "    time.sleep(2)\n", new_string: "    wait()\n" }, "/w/tests/a.py +1 -1"],
  ["write", { path: "/w/notes.md", content: "one\ntwo\n" }, "/w/notes.md +2"],
  ["bash", { command: "git push origin fix" }, "$ git push origin fix"],
  ["read", { path: "/w/a.py" }, "/w/a.py"],
  ["fetch", { url: "https://example.com/a" }, "example.com/a"],
])("a pending %s approval shows its summary and is answered with Allow and with Deny", async (name, args, summary) => {
  for (const action of ["approve", "deny"] as const) {
    const store = createRunStore((flush) => flush());
    for (const event of fromZetaEvent({ event: "approval_request", session_id: "s-1", request_id: "q-1", tool_call: { id: "c-1", name, arguments: args }, delegated: false })) store.dispatch(event);
    const answers: unknown[] = [];
    try {
      const ui = render(<ApprovalContext.Provider value={{ reason: null, decide: async (...answer) => { answers.push(answer); } }}>
        <div style={{ height: "600px", display: "flex" }}><ReadOnlyTranscript store={store} sessionId="s-1" cwd="/w" /></div>
      </ApprovalContext.Provider>);
      await act(async () => {});
      expect(ui.container.querySelector("[data-row-error]")?.textContent ?? null).toBeNull();
      const card = ui.container.querySelector("[data-part=approval][data-state=pending]")!;
      expect(card.querySelector(".approval-command")?.textContent).toBe(summary);
      await act(async () => { fireEvent.click(card.querySelector(`[data-action="${action}"]`)!); });
      expect(answers).toEqual([[action, "q-1", false]]);
    } finally {
      store.dispose();
    }
  }
});

// the app has no agents view yet: the row shows the child, never "details unavailable" or a control that goes nowhere
test("a sub-agent row shows its name and task, never 'details unavailable', and no dead link", async () => {
  const store = createRunStore((flush) => flush());
  store.dispatch({ type: "sub_agent", childRunId: "run-1", status: "done", name: "reviewer", task: "check the release", summary: "looks fine" });
  try {
    const ui = render(<div style={{ height: "600px", display: "flex" }}><ReadOnlyTranscript store={store} sessionId="s-1" cwd={null} /></div>);
    await act(async () => {});
    const text = ui.container.textContent ?? "";
    expect(text).toContain("reviewer");
    expect(text).toContain("check the release");
    expect(text).not.toContain("details unavailable");
    expect(ui.container.querySelectorAll("[data-part=sub-agent] :is(a, button), a[data-part=sub-agent], button[data-part=sub-agent]").length).toBe(0);
  } finally {
    store.dispose();
  }
});

test("a pending approval is the one accent block; once decided, its tool row says how it ended", async () => {
  const store = createRunStore((flush) => flush());
  for (const event of fromZetaHistory(rows)) store.dispatch(event);
  try {
    const ui = render(<div style={{ height: "600px", display: "flex" }}><ReadOnlyTranscript store={store} sessionId="s-1" cwd={null} /></div>);
    await act(async () => {});
    const pending = ui.container.querySelector("[data-part=approval][data-state=pending]")!;
    expect(pending.querySelector(".attention")?.textContent).toBe("approval needed");
    expect(ui.container.querySelectorAll(".attention").length).toBe(1);
    act(() => store.dispatch({ type: "approval_end", request_id: "q-1", decision: "deny" }));
    expect(ui.container.querySelector("[data-part=approval]")).toBeNull();
    expect(ui.container.querySelector('[data-part=tool][data-state="denied"] [data-part=tool-status]')?.textContent).toBe("Denied");
    expect(ui.container.querySelectorAll(".attention").length).toBe(0);
  } finally {
    store.dispose();
  }
});

// the tool row and the approval line say one word for an approval zeta ended unanswered (ideation-2 S2)
test.each([
  ["grace_expired", "Not answered"],
  ["controller_disconnected", "Not answered"],
  ["turn_canceled", "Stopped"],
])("a tool row whose approval was aborted with %s reads %s", async (reason, word) => {
  const store = createRunStore((flush) => flush());
  for (const event of fromZetaHistory(rows)) store.dispatch(event);
  try {
    const ui = render(<div style={{ height: "600px", display: "flex" }}><ReadOnlyTranscript store={store} sessionId="s-1" cwd={null} /></div>);
    await act(async () => {});
    act(() => store.dispatch({ type: "approval_end", request_id: "q-1", decision: "abort", data: { reason } }));
    expect(ui.container.querySelector(`[data-part=tool][data-state="${word.toLowerCase()}"] [data-part=tool-status]`)?.textContent).toBe(word);
  } finally {
    store.dispose();
  }
});

// zeta 425e6086 closes an approval whose controller left with abort and controller_disconnected: it was not answered
test.each([
  ["a controller that left", "not answered", { decision: "abort", reason: "controller_disconnected" }],
  ["a stopped turn", "stopped", { decision: "abort", reason: "turn_canceled" }],
  ["no stored outcome", "not answered", {}],
  ["an allow", "allowed", { decision: "allow" }],
])("an approval ended by %s with no tool row reads as %s", async (_, word, data) => {
  const store = createRunStore((flush) => flush());
  const event = { session_id: "s-1", request_id: "q-1", tool_call: { id: "c-9", name: "bash", arguments: { command: "true" } }, delegated: false };
  for (const wire of [{ event: "approval_request", ...event }, { event: "approval_end", ...event, data }]) for (const item of fromZetaEvent(wire)) store.dispatch(item);
  try {
    const ui = render(<div style={{ height: "600px", display: "flex" }}><ReadOnlyTranscript store={store} sessionId="s-1" cwd={null} /></div>);
    await act(async () => {});
    expect(ui.container.querySelector("[data-part=approval][data-state=done]")?.textContent).toBe(`bash ${word}`);
  } finally {
    store.dispose();
  }
});

// zeta's history cuts a long reply, so a code fence can lose its closing ``` (ux batch 5, major 4)
test("a code block from history is never streaming, even when the cut text has no closing fence", async () => {
  const code = Array.from({ length: 12 }, (_, line) => `line ${line} of a synthetic log`).join("\n");
  const store = createRunStore((flush) => flush());
  for (const event of fromZetaHistory([
    { id: "u-1", role: "user", content: [{ type: "text", text: "show the log" }], tool_result: null },
    { id: "a-1", role: "assistant", content: [{ type: "text", text: `here:\n\n\`\`\`text\n${code}` }], tool_result: null },
  ])) store.dispatch(event);
  try {
    const ui = render(<div style={{ height: "600px", display: "flex" }}><ReadOnlyTranscript store={store} sessionId="s-1" cwd={null} /></div>);
    await act(async () => {});
    expect(ui.container.querySelector('[data-part="md-code-block"]')).not.toBeNull();
    expect(ui.container.querySelectorAll('[data-state="streaming"]').length).toBe(0);
    expect(ui.container.textContent).not.toContain("streaming");
  } finally {
    store.dispose();
  }
});
