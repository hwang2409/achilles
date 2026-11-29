import "../test-dom";
// @ts-expect-error Bun supplies this module at test time; the web project does not install Bun types.
import { afterEach, expect, test } from "bun:test";
import React, { act } from "react";
import { cleanup, render } from "@testing-library/react";
import { createRunStore, type RunEvent } from "@fulcrum/core";
import { RunProvider, Timeline } from "@fulcrum/react";
import { fromZetaEvent, fromZetaHistory } from "@fulcrum/zeta";
import { CompactTool, ToolDisclosure } from "./CompactTool";

afterEach(cleanup);

// The same chat fed once as live zeta events and once as zeta history (a reload) must show the same rows.
// Each shape is the content an assistant turn carries next to its one tool call; extend the table for new shapes.
const calls = ["a", "b", "c", "d"].map((id) => ({ id, name: "read", arguments: { path: `/repo/${id}.ts` } }));
function chat(turn: (index: number) => unknown[]) {
  const live: unknown[] = [{ event: "agent_start", data: {} }, { event: "user_message", data: {}, message_id: "u", text: "go", mode: "send" }];
  const history: unknown[] = [{ id: "u", role: "user", content: [{ type: "text", text: "go" }] }];
  calls.forEach((call, index) => {
    const content = [...turn(index), { type: "tool_use", tool_call: call }];
    const result = { tool_call_id: call.id, content: "x", is_error: false };
    live.push(
      { event: "turn_start", data: { turn: index + 1 } },
      { event: "message_start", data: {} },
      { event: "assistant_message", data: { message_id: `m${index}` }, message: { role: "assistant", content } },
      { event: "tool_start", tool_call: call, data: {} },
      { event: "tool_end", tool_call: call, tool_result: result, data: {} },
      { event: "turn_end", data: { turn: index + 1 } },
    );
    history.push({ id: `m${index}`, role: "assistant", content }, { id: `r${index}`, role: "tool", content: [{ type: "text", text: "x" }], tool_result: result });
  });
  live.push({ event: "agent_end", data: {} });
  return { live: live.flatMap((event) => fromZetaEvent(event)), replay: fromZetaHistory(history) };
}

async function shownRows(events: readonly RunEvent[]) {
  const store = createRunStore((job) => job());
  for (const event of events) store.dispatch(event);
  const height = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
  Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get() { return this.matches('[data-part="timeline-scroll"]') ? 4000 : height?.get?.call(this) ?? 0; } });
  try {
    const { container, unmount } = render(<RunProvider store={store}><ToolDisclosure sessionId="s"><Timeline className="transcript" virtual renderers={{ tool: CompactTool }} /></ToolDisclosure></RunProvider>);
    await act(async () => { await new Promise((resolve) => requestAnimationFrame(resolve)); });
    const rows = [...container.querySelectorAll<HTMLElement>("[data-virtual-id]")].map((row) => row.textContent?.trim() ?? "").filter(Boolean);
    unmount();
    return rows;
  } finally {
    if (height) Object.defineProperty(HTMLElement.prototype, "clientHeight", height);
  }
}

const reads = ["Read a.ts", "Read b.ts", "Read c.ts", "Read d.ts"];
test.each([
  ["no reasoning", () => [], ["> go", "Read 4 files"]],
  ["an empty text block", () => [{ type: "text", text: "" }], ["> go", "Read 4 files"]],
  // codex sends encrypted reasoning with no summary as an empty thinking block with a signature
  ["empty thinking with a signature", () => [{ type: "thinking", text: "", signature: "enc" }], ["> go", "Read 4 files"]],
  ["text between the calls", (index: number) => index ? [{ type: "text", text: `step ${index}` }] : [], ["> go", reads[0], "step 1", reads[1], "step 2", reads[2], "step 3", reads[3]]],
] as [string, (index: number) => unknown[], string[]][])("live and replay show the same tool rows: %s", async (_name: string, turn: (index: number) => unknown[], expected: string[]) => {
  const { live, replay } = chat(turn);
  const shown = await shownRows(live);
  expect(shown).toEqual(await shownRows(replay));
  expect(shown.map((row) => row.replace(/\s+/g, " "))).toEqual(expected);
});
// live shows a redacted thinking block as a "redacted by the provider" row, which splits the calls; fulcrum's
// fromZetaHistory drops the block, so a reload groups them. add the row to the table above once fulcrum keeps it.
test.todo("live and replay show the same tool rows: redacted thinking");
