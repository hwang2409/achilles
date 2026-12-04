import "../test-dom";
// @ts-expect-error Bun supplies this module at test time; the web project does not install Bun types.
import { afterEach, describe, expect, test } from "bun:test";
import React, { act, Profiler } from "react";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { createRunStore, resolveToolView } from "@fulcrum/core";
import { RunProvider, Timeline } from "@fulcrum/react";
import { zetaTools } from "@fulcrum/zeta";
import { CompactTool, ToolDisclosure } from "./CompactTool";
import type { GroupCall } from "./toolGroups";

afterEach(cleanup);

type Store = ReturnType<typeof createRunStore>;
const call = (id: string, name: string, args: Record<string, unknown>) => ({ id, name, arguments: args });
const start = (store: Store, id: string, name: string, args: Record<string, unknown>) => {
  const tool = call(id, name, args);
  store.dispatch({ type: "tool_start", tool_call: tool, view: resolveToolView(zetaTools, tool) });
  return tool;
};
const finish = (store: Store, tool: ReturnType<typeof call>, content: string, is_error = false) =>
  store.dispatch({ type: "tool_end", tool_call: tool, tool_result: { tool_call_id: tool.id, content, is_error }, view: resolveToolView(zetaTools, tool) });
const read = (store: Store, id: string, content = `contents of ${id}`, is_error = false) => finish(store, start(store, id, "read", { path: `/repo/src/${id}.ts` }), content, is_error);

const renders = new Map<string, number>();
const renderers = {
  tool: ({ id }: { id: string }) => <Profiler id={id} onRender={() => renders.set(id, (renders.get(id) ?? 0) + 1)}><CompactTool id={id} /></Profiler>,
};
async function mount(store: Store) {
  const height = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
  Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get() { return this.matches('[data-part="timeline-scroll"]') ? 2000 : height?.get?.call(this) ?? 0; } });
  renders.clear();
  const mounted = render(<RunProvider store={store}><ToolDisclosure sessionId="s"><Timeline className="transcript" virtual renderers={renderers} /></ToolDisclosure></RunProvider>);
  await act(async () => { await new Promise((resolve) => requestAnimationFrame(resolve)); });
  const restore = () => { if (height) Object.defineProperty(HTMLElement.prototype, "clientHeight", height); else Reflect.deleteProperty(HTMLElement.prototype, "clientHeight"); };
  return { ...mounted, restore };
}
// what a reader sees: phrases outside hidden rows
const shown = (container: HTMLElement) => [...container.querySelectorAll<HTMLElement>('[data-part="tool-phrase"]')]
  .filter((element) => !element.closest("[hidden]")).map((element) => element.textContent);
const groupHead = (container: HTMLElement) => container.querySelector<HTMLElement>('[data-group="head"] > summary')!;

describe("adjacent tool calls read as one line", () => {
  test("four adjacent reads show one line, 'Read 4 files'; their own lines show only once it opens", async () => {
    const store = createRunStore((job) => job());
    for (const id of ["a", "b", "c", "d"]) read(store, id);
    const { container, restore } = await mount(store);
    try {
      expect(shown(container), "a closed group is one line").toEqual(["Read 4 files"]);
      await act(async () => { fireEvent.click(groupHead(container)); });
      expect(shown(container)).toEqual(["Read 4 files", "Read a.ts", "Read b.ts", "Read c.ts", "Read d.ts"]);
      expect(container.querySelector<HTMLDetailsElement>('[data-group="head"]')!.open).toBe(true);
      // each call still opens to its output in one click
      const member = container.querySelector<HTMLElement>('[data-id="tool:c"] > summary')!;
      await act(async () => { fireEvent.click(member); });
      expect(container.querySelector('[data-id="tool:c"] [data-part="tool-body"]')?.textContent).toContain("contents of c");
      await act(async () => { fireEvent.click(groupHead(container)); });
      expect(shown(container), "closing the group hides its calls again").toEqual(["Read 4 files"]);
    } finally { restore(); }
  });

  test("a failed call's error line shows while its group is closed", async () => {
    const store = createRunStore((job) => job());
    read(store, "a");
    read(store, "missing", "could not open path: /repo/src/missing.ts", true);
    start(store, "c", "read", { path: "/repo/src/c.ts" });
    const { container, restore } = await mount(store);
    try {
      expect(shown(container)).toEqual(["Reading 3 files", "Couldn't read missing.ts"]);
      expect(groupHead(container).querySelector(".tool-count")?.textContent).toBe("Tool calls: 3");
      expect(groupHead(container).querySelector('[data-status="failed"]')?.textContent).toBe("1 failed");
      expect([...container.querySelectorAll("summary")]).toEqual([groupHead(container)]);
      const error = [...container.querySelectorAll(".compact-tool-error")].filter((element) => !element.closest("[hidden]"));
      expect(error.map((element) => element.textContent)).toEqual(["could not open path: /repo/src/missing.ts"]);
    } finally { restore(); }
  });

  test("a tool, then a message, then a tool: no group", async () => {
    const store = createRunStore((job) => job());
    read(store, "a");
    store.dispatch({ type: "message_commit", message_id: "m", message: { role: "assistant", content: [{ type: "text", text: "Now the tests." }] } });
    finish(store, start(store, "b", "bash", { command: "npm test" }), "ok");
    const { container, restore } = await mount(store);
    try {
      expect(shown(container)).toEqual(["Read a.ts", "Ran npm test"]);
      expect(container.querySelector('[data-group]')).toBeNull();
    } finally { restore(); }
  });

  test("a running call shows its mark on the group line; a 5th read re-renders only the group's head", async () => {
    const store = createRunStore((job) => job());
    for (const id of ["a", "b", "c", "d"]) read(store, id);
    const { container, restore } = await mount(store);
    try {
      expect(shown(container)).toEqual(["Read 4 files"]);
      const before = new Map(renders);
      let fifth!: ReturnType<typeof call>;
      await act(async () => { fifth = start(store, "e", "read", { path: "/repo/src/e.ts" }); });
      expect(shown(container), "a running group says so in its verb").toEqual(["Reading 5 files"]);
      expect(container.querySelector('[data-group="head"] > summary [data-status="running"]'), "the running mark is on the group line").not.toBeNull();
      const again = ["a", "b", "c", "d"].map((id) => `tool:${id}`).filter((id) => renders.get(id) !== before.get(id));
      expect(again, "only the head re-renders for a new call").toEqual(["tool:a"]);
      await act(async () => { finish(store, fifth, "contents of e"); });
      expect(container.querySelector('[data-status="running"]')).toBeNull();
    } finally { restore(); }
  });

  test("a closed group is at most one tab stop", async () => {
    const store = createRunStore((job) => job());
    for (const id of ["a", "b", "c", "d"]) read(store, id);
    const { container, restore } = await mount(store);
    try {
      const focusable = 'a[href], button:not([disabled]), input:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';
      const stops = [...container.querySelectorAll<HTMLElement>(focusable)].filter((element) => !element.closest("[hidden]"));
      expect(stops.map((element) => element.closest("[data-virtual-id]")?.getAttribute("data-virtual-id"))).toEqual(["tool:a"]);
    } finally { restore(); }
  });
});

describe("toolGroupLabel", () => {
  test.each([
    [["read", "read", "read", "read"], "Read 4 files"],
    [["bash", "bash", "bash"], "Ran 3 commands"],
    [["read", "edit", "read", "bash"], "Read 2 files, edited 1, ran 1 command"],
    [["bash", "read"], "Ran 1 command, read 1 file"],
    [["github__create_issue", "agent_status"], "Used 2 tools"],
    [["read", "bash", "todo"], "Read 1 file, ran 1 command, used 1 tool"],
    [["read", "edit", "read", "bash", "bash", "bash", "fetch", "todo"], "Read 2 files, ran 3 commands, used 3 other tools"],
    [["todo", "read", "read", "edit", "edit", "edit", "bash"], "Read 2 files, edited 3, used 2 other tools"],
  ] as [string[], string][])("%j -> %s", async (names: string[], label: string) => {
    const { toolGroupLabel } = await import("./toolGroups");
    expect(toolGroupLabel(names)).toBe(label);
  });
});

// a call that never ran is counted by how it ended, never by its verb (ideation-2 S2)
describe("toolGroupLabel with calls that never ran", () => {
  test.each([
    [["read", "bash", "bash", { name: "edit", word: "denied" }], "Read 1 file, ran 2 commands, 1 denied"],
    [["bash", { name: "bash", word: "denied" }], "Ran 1 command, 1 denied"],
    [[{ name: "bash", word: "denied" }, { name: "edit", word: "denied" }], "2 denied"],
    [["read", { name: "bash", word: "not answered" }, { name: "bash", word: "stopped" }], "Read 1 file, 1 not answered, 1 stopped"],
    [["read", { name: "read", word: undefined }], "Read 2 files"],
  ] as [GroupCall[], string][])("%j -> %s", async (calls: GroupCall[], label: string) => {
    const { toolGroupLabel } = await import("./toolGroups");
    expect(toolGroupLabel(calls)).toBe(label);
  });

});

test("an assistant turn that shows nothing does not split calls; one with text, reasoning, or still streaming does", async () => {
  const { findToolGroups } = await import("./toolGroups");
  const items = new Map<string, unknown>([
    ["empty", { type: "message", active: false, message: { role: "assistant", content: [] } }],
    ["blank", { type: "message", active: false, message: { role: "assistant", content: [{ type: "text", text: "" }, { type: "reasoning", text: "", signature: "enc" }] } }],
    ["reasoning", { type: "message", active: false, message: { role: "assistant", content: [{ type: "reasoning", text: "hm" }] } }],
    // replay drops a redacted thinking block, so live hides it too (it has no text)
    ["redacted", { type: "message", active: false, message: { role: "assistant", content: [{ type: "reasoning", text: "", redacted: true }] } }],
    ["space", { type: "message", active: false, message: { role: "assistant", content: [{ type: "text", text: " \n\t" }] } }],
    ["streaming", { type: "message", active: true, message: { role: "assistant", content: [] } }],
  ]);
  const outline = ["t1", "empty", "t2", "blank", "t3", "reasoning", "t4", "t5", "redacted", "t6", "space", "t7", "streaming", "t8", "t9"].map((id) => ({ id, kind: /^t\d$/.test(id) ? "tool" as const : "message" as const }));
  expect(findToolGroups(outline, (id) => items.get(id) as never)).toEqual([["t1", "t2", "t3"], ["t4", "t5", "t6", "t7"], ["t8", "t9"]]);
});

test("tool runs never cross a durable turn boundary, even through an invisible message", async () => {
  const { findToolGroups } = await import("./toolGroups");
  const outline = [
    { id: "a", kind: "tool", turnId: "one" },
    { id: "b", kind: "tool", turnId: "one" },
    { id: "empty", kind: "message", turnId: "two" },
    { id: "c", kind: "tool", turnId: "two" },
    { id: "d", kind: "tool", turnId: "two" },
  ] as const;
  const empty = { id: "empty", type: "message", version: 1, active: false, message: { role: "assistant", content: [] } } as const;
  expect(findToolGroups(outline, (id) => id === empty.id ? empty : undefined)).toEqual([["a", "b"], ["c", "d"]]);
});
