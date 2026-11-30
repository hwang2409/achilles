import "../test-dom";
import { afterEach, beforeEach, expect, test } from "bun:test";
import React from "react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, render } from "@testing-library/react";
import { RunProvider, Timeline, type ToolItem } from "@fulcrum/react";
import { createRunStore } from "@fulcrum/core";
import { act } from "react";
import { CompactTool, ToolDisclosure } from "./CompactTool";
import { ModuleState } from "../surface/ModuleState";
import { focusable } from "../focusable";

// the app's real sheets, so these read the cascade the browser applies (happy-dom resolves media queries and var())
const sheets = ["tokens.css", "style.css", "chat/tool-summary.css", "chat/transcript.css"];
const happyDOM = (window as unknown as { happyDOM: { setViewport(size: { width: number; height: number }): void } }).happyDOM;
const viewport = { width: innerWidth, height: innerHeight };
let styles: HTMLStyleElement[] = [];
beforeEach(() => {
  styles = sheets.map((file) => {
    const style = document.createElement("style");
    style.textContent = readFileSync(join(import.meta.dir, "..", file), "utf8");
    document.head.append(style);
    return style;
  });
});
afterEach(() => {
  cleanup();
  styles.forEach((style) => style.remove());
  happyDOM.setViewport(viewport);
});

const command = "cd /fixture && find . -name '*.ts' -not -path './node_modules/*' | xargs wc -l | sort -n | tail -20";
const shellTool: ToolItem = {
  id: "tool", type: "tool", tool_call: { id: "call", name: "bash", arguments: { command } }, view: { kind: "shell" },
  output: { version: 1, length: 0, bytes: 0, lines: 0, retainedBytes: 0, omission: null, protocolTruncated: false, *chunks() {} },
  active: false, is_error: false, canceled: false, version: 1,
} as unknown as ToolItem;

test("at 390 a shell tool row is still one line: the phrase cut with an ellipsis, then the status mark right after it", () => {
  happyDOM.setViewport({ width: 390, height: 844 });
  const running = { ...shellTool, active: true };
  const store = { ...createRunStore(), getItem: () => running };
  const { container } = render(React.createElement("section", { className: "transcript" }, React.createElement(RunProvider, { store }, React.createElement(CompactTool, { id: "tool" }))));
  const part = (name: string) => getComputedStyle(container.querySelector(`[data-part="${name}"]`)!);
  // the phrase column is only as wide as the phrase, so the mark sits next to it, not at the far edge (S6a strict M1)
  expect(part("tool-header").gridTemplateColumns).toBe("auto minmax(0, max-content) auto minmax(0, 1fr)");
  const phrase = part("tool-phrase");
  expect([phrase.whiteSpace, phrase.textOverflow, phrase.overflow]).toEqual(["nowrap", "ellipsis", "hidden"]);
  expect(container.querySelector('[data-part="tool-status"]')?.getAttribute("aria-label")).toBe("Running");
});

test("empty-chat starters carry the secondary button border", () => {
  // a plain color for the token: happy-dom does not resolve light-dark()
  const { container } = render(React.createElement("div", { className: "chat-starters", style: { "--g1-control-border": "rgb(1, 2, 3)" } }, React.createElement("button", { type: "button" }, "make a page")));
  expect(getComputedStyle(container.querySelector("button")!).borderTopColor).toBe("rgb(1, 2, 3)");
});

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
    const { container } = render(React.createElement(RunProvider, { store }, React.createElement(ToolDisclosure, { sessionId: "fixture" }, React.createElement(Timeline, { virtual: true, renderers: { tool: CompactTool } }))));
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

// ux U7 m5: the skeleton sat 24 px (16 px at 390) inside the transcript column, under a 20 px heading
test("the chat skeleton starts on the transcript column's edge, with body-size copy", () => {
  const style = document.createElement("style");
  style.textContent = readFileSync(join(import.meta.dir, "..", "surface/surface.css"), "utf8");
  document.head.prepend(style);
  try {
    const { container } = render(React.createElement("section", { className: "transcript chat-loading" }, React.createElement(ModuleState, { kind: "loading", title: "loading chat…" })));
    const state = getComputedStyle(container.querySelector(".module-state")!);
    // happy-dom keeps padding-inline as written, not as left and right
    expect(state.getPropertyValue("padding-inline"), "the skeleton's own side inset").toBe("0");
    expect(getComputedStyle(container.querySelector(".module-state h2")!).fontSize, "the first message's size, not the 20 px title").toBe("15px");
  } finally { style.remove(); }
});

// ux U7 m6: at 390 a starter without a tag was 60 px tall with an empty second row
test("at 390 a starter without a tag is one touch-height line; one with a tag keeps its second line", () => {
  happyDOM.setViewport({ width: 390, height: 844 });
  // happy-dom matches no comma-separated media list; a browser matches when any part does, here the width
  for (const style of styles) style.textContent = style.textContent!.replaceAll("(max-width: 760px), (max-height: 500px)", "(max-width: 760px)");
  const { container } = render(React.createElement("div", { className: "chat-starters" },
    React.createElement("button", { type: "button", id: "plain" }, React.createElement("span", null, "make a page")),
    React.createElement("button", { type: "button", id: "tagged" }, React.createElement("span", null, "continue"), React.createElement("i", null, "1 waiting"))));
  const plain = getComputedStyle(container.querySelector("#plain")!);
  const tagged = getComputedStyle(container.querySelector("#tagged")!);
  expect([plain.minHeight, plain.gridTemplateRows]).toEqual(["44px", ""]);
  expect([tagged.minHeight, tagged.gridTemplateRows]).toEqual(["60px", "auto auto"]);
});

// ux U7b N4: the composer showed no focus at all (its textarea has no outline, and the box border did not change).
// happy-dom matches no :focus-within and drops a border whose var() holds light-dark(), so this reads the rule the
// browser applies from the sheet itself (chromium's computed value is in the slice's screenshots log)
test("focus inside the composer darkens its 1px border to the control border, the same weight, no glow", () => {
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(readFileSync(join(import.meta.dir, "..", "composer/composer.css"), "utf8"));
  const rules = [...sheet.cssRules].filter((rule): rule is CSSStyleRule => rule instanceof CSSStyleRule);
  const focus = rules.filter((rule) => rule.selectorText.split(",").some((part) => part.trim() === '.main-pane [data-part="composer"]:focus-within'));
  expect(focus.map((rule) => rule.style.getPropertyValue("border-color")), "the composer's focus rule").toEqual(["var(--g1-control-border)"]);
  for (const property of ["border-width", "border-top-width", "border", "box-shadow", "outline", "filter", "backdrop-filter"]) expect(focus[0]!.style.getPropertyValue(property), `focus sets ${property}`).toBe("");
});
