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
  { label: "a long first sentence stays whole", summary: `${"Keep the whole first sentence readable ".repeat(3)}and short.`.trim(), title: `${"Keep the whole first sentence readable ".repeat(3)}and short.`.trim() },
  { label: "longer text is cut at a word edge", summary: "word ".repeat(50), title: `${"word ".repeat(31)}word…` },
  { label: "one long word is cut by characters", summary: "a".repeat(220), title: `${"a".repeat(159)}…` },
  { label: "empty", summary: "  ", title: "(empty)" },
  { label: "a bare heading marker is skipped", summary: "##\nUse plain cards.", title: "Use plain cards." },
  { label: "a rule is skipped", summary: "---\nUse plain cards.", title: "Use plain cards." },
  { label: "a spaced rule is skipped", summary: "- - -\nUse plain cards.", title: "Use plain cards." },
  { label: "only markers", summary: "##\n---", title: "(empty)" },
  { label: "emoji are never split", summary: "\u{1F600}".repeat(200), title: `${"\u{1F600}".repeat(159)}…` },
  { label: "joined emoji are never split", summary: `${"a".repeat(158)}\u{1F469}\u200D\u{1F4BB}b end`, title: `${"a".repeat(158)}\u{1F469}\u200D\u{1F4BB}…` },
])("memory title: $label", ({ summary, title }) => {
  const result = memoryTitle(summary);
  expect(result).toBe(title);
  expect(Array.from(new Intl.Segmenter().segment(result)).length).toBeLessThanOrEqual(160);
});

test("memory title works without Intl.Segmenter and counts code points", async () => {
  const segmenter = Intl.Segmenter;
  // @ts-expect-error: an older browser has no Intl.Segmenter
  delete Intl.Segmenter;
  try {
    const { memoryTitle: title } = await import(`./memoryTitle?no-segmenter`);
    expect(title("\u{1F600}".repeat(200))).toBe(`${"\u{1F600}".repeat(159)}…`);
  } finally {
    Intl.Segmenter = segmenter;
  }
});

test("a short word before one very long word is cut by characters, not at the space", () => {
  expect(memoryTitle(`a ${"b".repeat(200)}`)).toBe(`a ${"b".repeat(157)}…`);
});
