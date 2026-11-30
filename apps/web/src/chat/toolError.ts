// The plain error line of a failed tool call: cause first, one sentence, no labels, markup, stack frames, or chat folder.
// Internal to toolRowState.ts. It reads only the result text, which live and replayed calls share (never the exit code:
// live calls have it, replayed ones do not).

const MAX_LINE = 120;
const MAX_READ = 64_000;

// zeta's page tool error codes (src/achilles/validation.py, src/achilles/mcp_server.py)
const CODES: Record<string, string> = {
  build_unavailable: "Couldn't build the page",
  not_found: "Not found",
  no_code: "The page has no code yet",
  forbidden: "This chat can't use that page",
  tool_changed: "The page tool changed; try again",
  invalid_input: "The request was not valid",
};

type Source = { chunks(): Iterable<{ text: string }> };
/** The end of a text source, where a result's error and hint sit. */
export function tailText(source: Source | undefined): string {
  let text = "";
  for (const chunk of source?.chunks() ?? []) {
    text += chunk.text;
    if (text.length > MAX_READ * 2) text = text.slice(-MAX_READ);
  }
  return text.slice(-MAX_READ);
}

const firstLine = (text: string) => text.split("\n").map((line) => line.trim()).find(Boolean) ?? "";
const lastLine = (text: string) => text.split("\n").map((line) => line.trim()).filter(Boolean).at(-1) ?? "";
const scalar = (value: unknown) => typeof value === "string" && value.trim() ? value : typeof value === "number" ? String(value) : undefined;

// zeta's bash result: [timeout marker\n] "stdout:\n" + stdout + "\nstderr:\n" + stderr [+ "\nhint: " + hint]
function bashLine(text: string): [line: string, quoted: boolean] {
  const split = text.lastIndexOf("\nstderr:\n");
  const timeout = /\[timed out after ([\d.]+)s; process group killed\]/.exec(text);
  if (timeout) return [`Timed out after ${timeout[1]} s`, false];
  let stderr = split < 0 ? "" : text.slice(split + 9);
  const hintAt = stderr.lastIndexOf("\nhint: ");
  const hint = hintAt < 0 ? (stderr.startsWith("hint: ") ? stderr.slice(6) : "") : stderr.slice(hintAt + 7);
  if (hintAt >= 0) stderr = stderr.slice(0, hintAt); else if (stderr.startsWith("hint: ")) stderr = "";
  // a Python traceback ends with its cause
  const line = /^\s*Traceback \(most recent call last\):/.test(stderr) ? lastLine(stderr) : firstLine(stderr);
  // the command's stdout is never the error: an exit 1 with only stdout is a failure that printed no error
  // the program's own words keep their case ("cat: a.txt: No such file or directory")
  return line ? [line, true] : [firstLine(hint) || "The command failed and printed no error.", false];
}

function jsonLine(text: string): string | undefined {
  if (!/^\s*\{/.test(text)) return undefined;
  let value: unknown;
  try { value = JSON.parse(text); } catch { return undefined; }
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const diagnostics = Array.isArray(record.diagnostics) ? scalar(record.diagnostics[0]) : scalar(record.diagnostics);
  const detail = scalar(record.hint) ?? scalar(record.message) ?? scalar(record.error) ?? diagnostics;
  const code = typeof record.code === "string" ? CODES[record.code] : undefined;
  const expected = record.code === "invalid_input" ? scalar(record.expected) : undefined;
  const cause = detail && firstLine(detail);
  if (code && (cause || expected)) return `${code}: ${cause ?? expected}`;
  return code ?? cause ?? scalar(record.code);
}

function textLine(text: string, cwd?: string | null): string {
  let line = text;
  const missing = /\[Errno 2\] No such file or directory: '([^']+)'/.exec(line);
  if (missing) return `File not found: ${relative(missing[1]!, cwd)}`;
  line = firstLine(line);
  while (/^(request failed|failed|error)\s*:\s*/i.test(line)) line = line.replace(/^(request failed|failed|error)\s*:\s*/i, "");
  const http = /^HTTP (\d{3})\b/.exec(line);
  if (http) {
    const status = Number(http[1]);
    if (status === 404) return "Page not found (404)";
    if (status === 401 || status === 403) return `Access denied (${status})`;
    if (status >= 500) return `The site had an error (${status})`;
  }
  // markup, response bodies, and long lists are not the cause
  for (const cut of [" (HTTP", "body:", "<", "; available", " Require stack"]) {
    const at = line.indexOf(cut);
    if (at > 0) line = line.slice(0, at);
  }
  return line;
}

const relative = (text: string, cwd?: string | null) => {
  const base = cwd?.replace(/\/+$/, "");
  if (!base) return text;
  return text.split(`/private${base}/`).join("").split(`${base}/`).join("");
};

const finish = (line: string, cwd: string | null | undefined, quoted: boolean) => {
  let text = relative(line, cwd).replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().replace(/[\s:;,]+$/, "");
  // one sentence: the cause
  const end = /[.!?](\s|$)/.exec(text);
  if (end) text = text.slice(0, end.index + 1);
  if (!quoted) text = text.charAt(0).toUpperCase() + text.slice(1);
  return text.length > MAX_LINE ? `${text.slice(0, MAX_LINE - 1)}…` : text;
};

/** One plain line for a failed call's result text; `shell` for a command's result; cwd is the chat folder (paths inside it lose it). */
export function errorLine(text: string, shell: boolean, cwd?: string | null): string {
  const [line, quoted] = (shell && /\nstderr:\n|^stdout:\n|\[timed out after/.test(text) ? bashLine(text) : undefined) ?? [jsonLine(text) ?? textLine(text, cwd), false];
  return finish(line, cwd, quoted) || "The tool failed without an error message.";
}
