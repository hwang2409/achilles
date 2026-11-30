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
  // camelCase names split into words (#400 m2)
  ["memory__searchNodes", { query: "x" }, "Used search nodes (memory)"],
  ["createIssue", {}, "Create issue"],
  // a page's own tool named like a zeta tool reads by its own name (#400 m4)
  ["achilles__finish", {}, "Finish"],
  ["achilles__read", { path: "a.ts" }, "Read"],
  // an empty description falls back to the prompt (#400 m5)
  ["agent", { description: "", prompt: "x" }, "Started agent: x"],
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

// the verb takes the tense of the call: running and failed calls never claim success (S6a strict M1, M3)
test.each([
  ["read", { path: "/repo/app.ts" }, "Reading app.ts", "Couldn't read app.ts"],
  ["bash", { command: "npm test" }, "Running npm test", "Command failed: npm test"],
  ["fetch", { url: "https://example.com/a" }, "Fetching example.com", "Couldn't fetch example.com"],
  ["websearch", { query: "orca" }, 'Searching the web for "orca"', 'Couldn\'t search the web for "orca"'],
  ["skill", { name: "ponytail" }, "Loading skill ponytail", "Couldn't load skill ponytail"],
  ["agent", { description: "review" }, "Starting agent: review", "Couldn't start agent: review"],
  ["achilles__write_page", {}, "Updating the page", "Couldn't update the page"],
  ["achilles__render_page", {}, "Checking how the page looks", "Couldn't check how the page looks"],
  ["achilles__create_page", { title: "Notes" }, 'Creating page "Notes"', 'Couldn\'t create page "Notes"'],
  ["github__create_issue", {}, "Using create issue (github)", "Couldn't use create issue (github)"],
  ["achilles__add_book", {}, "Add book", "Couldn't add book"],
  ["mcp_discover", {}, "Looking up MCP tools", "Couldn't look up MCP tools"],
])("%s %j: running %s, failed %s", (name, args, running, failed) => {
  expect([toolPhrase(name, args, "running"), toolPhrase(name, args, "failed")]).toEqual([running, failed]);
});
