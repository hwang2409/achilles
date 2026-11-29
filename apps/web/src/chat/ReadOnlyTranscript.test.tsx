import "../test-dom";
// @ts-expect-error Bun supplies this module at test time; the web project does not install Bun types.
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";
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

test("a sub-agent card opens the child's run on the agents page, never 'details unavailable'", async () => {
  const store = createRunStore((flush) => flush());
  store.dispatch({ type: "sub_agent", childRunId: "run-1", status: "done", name: "reviewer", task: "check the release", summary: "looks fine" });
  const opened: string[] = [];
  const assign = spyOn(location, "assign").mockImplementation((url: string | URL) => { opened.push(String(url)); });
  try {
    const ui = render(<div style={{ height: "600px", display: "flex" }}><ReadOnlyTranscript store={store} sessionId="s-1" cwd={null} /></div>);
    await act(async () => {});
    expect(ui.container.textContent).not.toContain("details unavailable");
    const card = ui.container.querySelector<HTMLButtonElement>("button[data-part=sub-agent]")!;
    expect(card).toBeTruthy();
    act(() => card.click());
    expect(opened).toEqual(["/agents/s-1/run-1"]);
  } finally {
    assign.mockRestore();
    store.dispose();
  }
});
