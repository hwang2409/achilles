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
  { label: "a bare heading marker is skipped", summary: "##\nUse plain cards.", title: "Use plain cards." },
  { label: "a rule is skipped", summary: "---\nUse plain cards.", title: "Use plain cards." },
  { label: "a spaced rule is skipped", summary: "- - -\nUse plain cards.", title: "Use plain cards." },
  { label: "only markers", summary: "##\n---", title: "(empty)" },
  { label: "emoji are never split", summary: "\u{1F600}".repeat(100), title: `${"\u{1F600}".repeat(89)}…` },
  { label: "joined emoji are never split", summary: `${"a".repeat(88)}\u{1F469}\u200D\u{1F4BB} end`, title: `${"a".repeat(88)}\u{1F469}\u200D\u{1F4BB}…` },
])("memory title: $label", ({ summary, title }) => {
  const result = memoryTitle(summary);
  expect(result).toBe(title);
  expect(Array.from(new Intl.Segmenter().segment(result)).length).toBeLessThanOrEqual(90);
});

test("memory title works without Intl.Segmenter and counts code points", async () => {
  const segmenter = Intl.Segmenter;
  // @ts-expect-error: an older browser has no Intl.Segmenter
  delete Intl.Segmenter;
  try {
    const { memoryTitle: title } = await import(`./memoryTitle?no-segmenter`);
    expect(title("\u{1F600}".repeat(100))).toBe(`${"\u{1F600}".repeat(89)}…`);
  } finally {
    Intl.Segmenter = segmenter;
  }
});
