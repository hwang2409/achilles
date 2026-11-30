// a first message often starts with markdown ("# Orchestrate", "> quote", "**bold**"); a title shows the words only.
// "__" stays: it is more often a name (`__init__`) than bold
export const plainTitle = (title: string) => title.replace(/^\s*(?:(?:#{1,6}|>|[-*+]|\d+[.)])\s+)+/, "").replace(/\*\*|`/g, "").trim() || title;
