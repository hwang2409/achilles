import "../test-dom";
// @ts-expect-error Bun supplies this module at test time; the web project does not install Bun types.
import { afterAll, afterEach, expect, test } from "bun:test";
import { createRunStore } from "@fulcrum/core";
import { fromZetaHistory } from "@fulcrum/zeta";
const { act, cleanup, render } = await import("@testing-library/react");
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

// web-next has no agents view yet: the row shows the child, never "details unavailable" or a control that goes nowhere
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
