import { expect, test } from "bun:test";
import { toolPhrase } from "./toolPhrase";

// zeta's tool names and argument shapes (zeta src/zeta/tools/*), achilles' page tools, and MCP tools
test.each([
  ["bash", { command: "npm install", timeout: 120 }, "Ran npm install"],
  ["bash", { cmd: "ls -la\nwc -l a.ts" }, "Ran ls -la wc -l a.ts"],
  ["run_background", { command: "npm run dev" }, "Started in the background: npm run dev"],
  ["read", { path: "/repo/src/app.ts", offset: 0, limit: 40 }, "Read app.ts"],
  ["edit", { path: "/repo/src/app.ts", old_string: "a", new_string: "b" }, "Edited app.ts"],
  ["write", { path: "notes/todo.md", content: "x" }, "Wrote todo.md"],
  ["websearch", { query: "orca ui", max_results: 5 }, 'Searched the web for "orca ui"'],
  ["fetch", { url: "https://example.com/a?b=1" }, "Fetched example.com"],
  ["agent", { prompt: "long contract…", description: "review the parser", agent_type: "reviewer" }, "Started agent: review the parser"],
  ["agent_status", {}, "Checked agents"],
  ["skill", { name: "design" }, "Loaded skill design"],
  ["github__create_issue", { title: "bug" }, "Used create issue (github)"],
  ["mcp__github__create_issue", { title: "bug" }, "Used create issue (github)"],
  ["achilles__write_page", { source: "…", dependencies: {} }, "Updated the page"],
  ["achilles__edit_page", { edits: [] }, "Edited the page"],
  ["achilles__read_page_file", { path: "src/Page.tsx" }, "Read page file Page.tsx"],
  ["achilles__create_page", { route: "/notes", title: "Notes" }, 'Created page "Notes"'],
  ["achilles__list_books", { status: "done" }, "List books"],
  ["read", {}, "Read"],
  ["", null, "Used a tool"],
])("%s %j reads as %s", (name, args, expected) => {
  expect(toolPhrase(name, args)).toBe(expected);
});

test("a hostile argument stays one bounded line", () => {
  const phrase = toolPhrase("bash", { command: `echo ${"x".repeat(5_000)}\u0000\n` });
  expect(phrase.length).toBeLessThanOrEqual(164);
  expect(phrase).not.toMatch(/[\u0000-\u001f]/);
});
