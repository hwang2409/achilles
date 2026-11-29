import { expect, test } from "bun:test";
import { memoryTitle } from "./memoryTitle";

test.each([
  { label: "short text stays whole", summary: "Use plain cards.", title: "Use plain cards." },
  { label: "first sentence after 24 characters", summary: "The page list reads newest first. It keeps 50 rows per page.", title: "The page list reads newest first." },
  { label: "a short first sentence is not a title", summary: "Yes. The page list reads newest first, always.", title: "Yes. The page list reads newest first, always." },
  { label: "semicolon and dash end a title", summary: "Keep the export as plain csv files; no xlsx", title: "Keep the export as plain csv files" },
  { label: "dash", summary: "Store each reply as one json line — the old text format is gone", title: "Store each reply as one json line" },
  { label: "markdown is stripped", summary: "## **Use** `bun test` and [the docs](https://example.test) for _every_ check", title: "Use bun test and the docs for every check" },
  { label: "names keep their underscores", summary: "Page `agent_output` by `created_ns`", title: "Page agent_output by created_ns" },
  { label: "list marker", summary: "- [ ] write the parser", title: "write the parser" },
  { label: "long text is clipped with an ellipsis", summary: "word ".repeat(40), title: `${"word ".repeat(17)}word…` },
  { label: "empty", summary: "  ", title: "(empty)" },
])("memory title: $label", ({ summary, title }) => {
  const result = memoryTitle(summary);
  expect(result).toBe(title);
  expect(result.length).toBeLessThanOrEqual(90);
});
