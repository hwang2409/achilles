// A memory entry is usually one long paragraph. Its list title is the first sentence as plain text, at most 160 characters.
const MAX = 160;
// a sentence end this early is likely an abbreviation or a "Yes.", not the end of the title
const MIN_SENTENCE = 24;
// whole characters: an emoji sequence is one. A browser with no Intl.Segmenter (Firefox before 125) counts code points.
const segmenter = typeof Intl.Segmenter === "function" ? new Intl.Segmenter() : null;
const graphemes = (text: string) => segmenter ? Array.from(segmenter.segment(text), ({ segment }) => segment) : Array.from(text);

const plain = (markdown: string) => markdown
  .split("\n")
  // a line that is only a marker ("##", "-") or a rule ("---") has no title text
  // the rule goes first: a spaced rule "- - -" starts like a list marker
  .map((line) => line.replace(/^\s*(?:[-*_=]\s*){3,}$/, "").replace(/^\s*(?:#+|[-*+]|\d+\.)(?:\s+|$)(?:\[[ xX]\]\s+)?/, ""))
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
  // count and cut whole characters, so an emoji or an accent is never split; cut at the last word edge when there is one
  const chars = graphemes(sentence);
  if (chars.length <= MAX) return sentence;
  const cut = chars.slice(0, MAX - 1).join("");
  const edge = /\s/.test(chars[MAX - 1]!) ? cut.length : cut.search(/\s\S*$/);
  // a word edge that drops more than half the title ("a <long token>" -> "a…") loses to a cut by characters
  return `${(edge >= cut.length / 2 ? cut.slice(0, edge) : cut).trimEnd()}…`;
}
