// A memory entry is usually one long paragraph. Its list title is the first sentence as plain text, at most 90 characters.
const MAX = 90;
// a sentence end this early is likely an abbreviation or a "Yes.", not the end of the title
const MIN_SENTENCE = 24;
const graphemes = new Intl.Segmenter();

const plain = (markdown: string) => markdown
  .split("\n")
  // a line that is only a marker ("##", "-") or a rule ("---") has no title text
  .map((line) => line.replace(/^\s*(?:#+|[-*+]|\d+\.)(?:\s+|$)(?:\[[ xX]\]\s+)?/, "").replace(/^\s*(?:[-*_=]\s*){3,}$/, ""))
  .join(" ")
  .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
  .replace(/[*~`]+/g, "")
  // `_` marks emphasis only at a word edge; inside a word it is part of a name like `agent_output`
  .replace(/(^|\s)_+|_+(?=\s|$|[.,;:!?])/g, "$1")
  .replace(/\s+/g, " ")
  .trim();

export function memoryTitle(summary: string) {
  const text = plain(summary);
  if (!text) return "(empty)";
  const end = text.slice(MIN_SENTENCE).search(/\. |; | — /);
  const sentence = end < 0 ? text : text.slice(0, MIN_SENTENCE + end + (text[MIN_SENTENCE + end] === "." ? 1 : 0));
  // count and cut whole characters, so an emoji or an accent is never split
  const chars = Array.from(graphemes.segment(sentence), ({ segment }) => segment);
  return chars.length <= MAX ? sentence : `${chars.slice(0, MAX - 1).join("").trimEnd()}…`;
}
