import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const root = import.meta.dir;
const gatedHover = /^\(hover:\s*hover\)\s+and\s+\(pointer:\s*fine\)$/;
const spacing = /^(?:gap|(?:row|column)-gap|(?:padding|margin|inset)(?:-.+)?|top|right|bottom|left|(?:text-underline|outline)-offset)$/;
const length = /(?:^|[^\w.-])-?(?:[1-9]\d*(?:\.\d+)?|0?\.\d*[1-9]\d*)(?:px|r?em|[dls]?v[hw]|vmin|vmax|ch|ex|cm|mm|in|pt|pc|q)\b/i;

function* sourceFiles(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const file = join(dir, entry.name);
    if (entry.isDirectory()) yield* sourceFiles(file);
    else if (/\.(css|tsx?|jsx?)$/.test(file) && !/\.test\.[jt]sx?$/.test(file)) yield file;
  }
}

test("styles use tokens, hover is gated, and actions use Button", () => {
  const findings: string[] = [];
  for (const file of sourceFiles(root)) {
    const name = relative(root, file);
    const text = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    if (!file.endsWith(".css")) {
      if (name !== "layout/Button.tsx" && /<button\b|(?:createElement|jsx)\(\s*["']button["']/.test(text)) findings.push(`${name}: use Button for actions`);
      continue;
    }
    if (name === "layout/tokens.css") continue;
    const scopes: boolean[] = [];
    for (const [, fragment, end] of text.matchAll(/([^{};]+)([{};])|()([{}])/g)) {
      const value = fragment.trim();
      if (end === "{") {
        if (value.includes(":hover") && !scopes.includes(true)) findings.push(`${name}: gate ${value} by hover and pointer capability`);
        scopes.push(value.startsWith("@media ") && gatedHover.test(value.slice(7).trim()));
      } else {
        const declaration = /^([\w-]+)\s*:\s*(.*)$/s.exec(value);
        if (declaration) {
          const [, property, raw] = declaration;
          const untokenized = raw.replace(/var\(--[\w-]+\)/g, "");
          if ((spacing.test(property) && length.test(untokenized)) || property.startsWith("--") ||
              (property === "z-index" && untokenized.trim() !== "") ||
              (/^(transition|animation)(-|$)/.test(property) && /\b(ease(?:-in-out|-in|-out)?|linear|cubic-bezier|steps|step-start|step-end)\b/.test(untokenized))) {
            findings.push(`${name}: tokenize ${value}`);
          }
          if (property.includes("background") && /:hover/.test(text) && scopes.includes(true) && untokenized.trim() !== "") findings.push(`${name}: use a hover token in ${value}`);
        }
        if (end === "}") scopes.pop();
      }
    }
  }
  expect(findings).toEqual([]);
});
