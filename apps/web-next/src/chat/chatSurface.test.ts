import "../test-dom";
import { afterEach, expect, test } from "bun:test";
import React, { act } from "react";
import { cleanup, render } from "@testing-library/react";
import { RunProvider, Timeline } from "@fulcrum/react";
import { createRunStore } from "@fulcrum/core";
import { CompactTool, ToolDisclosure } from "./CompactTool";

const focusable = "button:not(:disabled), a[href], input:not(:disabled), textarea:not(:disabled), summary, iframe, audio[controls], video[controls], [contenteditable]:not([contenteditable='false']), [tabindex]:not([tabindex='-1'])";
afterEach(cleanup);

// ux U7 m3: fulcrum's virtual row and the tool's summary were two tab stops on the same box
test("each tool row in the virtual transcript is one tab stop; arrow keys still reach the row", async () => {
  const height = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
  Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get() { return this.matches('[data-part="timeline-scroll"]') ? 600 : height?.get?.call(this) ?? 0; } });
  try {
    const store = createRunStore((job) => job());
    // a message between the calls, so they stay two rows and do not group (toolGroups.test.tsx)
    for (const id of ["first", "second"]) {
      const call = { id, name: "bash", arguments: { command: `echo ${id}` } };
      store.dispatch({ type: "tool_start", tool_call: call });
      store.dispatch({ type: "tool_end", tool_call: call, tool_result: { tool_call_id: id, content: id, is_error: false } });
      if (id === "first") store.dispatch({ type: "message_commit", message_id: "between", message: { role: "assistant", content: [{ type: "text", text: "next" }] } });
    }
    const { container } = render(React.createElement(RunProvider, { store }, React.createElement(ToolDisclosure, { sessionId: "fixture", children: React.createElement(Timeline, { virtual: true, renderers: { tool: CompactTool } }) })));
    await act(async () => { await new Promise((resolve) => requestAnimationFrame(resolve)); });
    const rows = [...container.querySelectorAll<HTMLElement>("[data-virtual-id]")].filter((row) => row.querySelector('[data-part="tool"]'));
    expect(rows.length).toBe(2);
    for (const row of rows) {
      const stops = [row, ...row.querySelectorAll<HTMLElement>("*")].filter((element) => element.matches(focusable));
      expect(stops.map((element) => element.tagName), "tab stops in one tool row").toEqual(["SUMMARY"]);
      // still focusable by script, so fulcrum's arrow keys move to it
      expect(row.tabIndex).toBe(-1);
    }
  } finally {
    if (height) Object.defineProperty(HTMLElement.prototype, "clientHeight", height);
    else Reflect.deleteProperty(HTMLElement.prototype, "clientHeight");
  }
});
