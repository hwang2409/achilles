import "../test-dom";
import { afterEach, beforeEach, expect, test } from "bun:test";
import React from "react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, render } from "@testing-library/react";
import { RunProvider, type ToolItem } from "@fulcrum/react";
import { createRunStore } from "@fulcrum/core";
import { CompactTool } from "./CompactTool";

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

test("at 390 a shell tool row is name and status on line one, then the command on one ellipsized line", () => {
  happyDOM.setViewport({ width: 390, height: 844 });
  const store = { ...createRunStore(), getItem: () => shellTool };
  const { container } = render(React.createElement("section", { className: "transcript" }, React.createElement(RunProvider, { store }, React.createElement(CompactTool, { id: "tool" }))));
  const part = (name: string) => getComputedStyle(container.querySelector(`[data-part="${name}"]`)!);
  expect(part("tool-name").gridRow).toBe("1");
  expect(part("tool-status").gridRow).toBe("1");
  const summary = part("tool-summary");
  expect([summary.gridRow, summary.gridColumn, summary.whiteSpace, summary.textOverflow, summary.overflow]).toEqual(["2", "2 / -1", "nowrap", "ellipsis", "hidden"]);
});

test("empty-chat starters carry the secondary button hairline", () => {
  // a plain color for the token: happy-dom does not resolve light-dark()
  const { container } = render(React.createElement("div", { className: "chat-starters", style: { "--g1-border": "rgb(1, 2, 3)" } }, React.createElement("button", { type: "button" }, "make a page")));
  expect(getComputedStyle(container.querySelector("button")!).borderTopColor).toBe("rgb(1, 2, 3)");
});
