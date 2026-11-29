import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

// the button ratchet: an action is <Button> (surface/Button.tsx), so its colour, edge, focus ring and states come from one place.
// raw <button> elements outside surface/ may only go down per file. a rise fails with the lines; a drop fails until the baseline
// below is lowered, so the count tightens with every move to <Button>
const root = import.meta.dir;
const RAW = /<button\b/g;

// comments name <button> in prose; only code counts
const rawButtons = (text: string) => {
  const code = text.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, " ")).replace(/\{\/\*[\s\S]*?\*\/\}/g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
  return [...code.matchAll(RAW)].map((m) => code.slice(0, m.index).split("\n").length);
};

const tsxFiles = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
  entry.isDirectory() ? (entry.name === "surface" && dir === root ? [] : tsxFiles(join(dir, entry.name)))
    : entry.name.endsWith(".tsx") && !/\.test\.tsx$|fixture/.test(entry.name) ? [join(dir, entry.name)] : []);

// counts per file on main at U3b. lower a number when you move a raw <button> to <Button>; never raise one
const baseline: Record<string, number> = {
  "App.tsx": 28,
  "AppShell.tsx": 4,
  "EmptyChat.tsx": 1,
  "PageChatHeader.tsx": 6,
  "SettingsDialog.tsx": 4,
  "agents/AgentControlViews.tsx": 3,
  "agents/AgentRunDetail.tsx": 1,
  "agents/AgentsModule.tsx": 3,
  "agents/ChatAgents.tsx": 2,
  "agents/ChildComposer.tsx": 2,
  "chat/AuthErrorRecovery.tsx": 3,
  "chat/BackgroundTasks.tsx": 1,
  "chat/branches.tsx": 3,
  "composer/ComposerCommands.tsx": 2,
  "composer/ComposerModes.tsx": 1,
  "composer/ImageChips.tsx": 1,
  "composer/PlainComposer.tsx": 3,
  "composer/QueuedMessages.tsx": 4,
  "composer/VimComposer.tsx": 2,
  "create/CreateLanding.tsx": 4,
  "library/LibraryModule.tsx": 3,
  "mcp/McpAuthActions.tsx": 3,
  "mcp/McpModule.tsx": 2,
  "page/EnumListbox.tsx": 1,
  "page/HistoryDialog.tsx": 3,
  "page/InstructionsDialog.tsx": 2,
  "page/PageArchive.tsx": 5,
  "page/PagesLanding.tsx": 5,
  "projects/ProjectsModule.tsx": 1,
  "sessions/SessionsModule.tsx": 10,
  "settings/SettingsModule.tsx": 2,
  "telemetry/AggregateViews.tsx": 2,
  "telemetry/SessionDetail.tsx": 3,
  "telemetry/Sessions.tsx": 1,
  "telemetry/SpanInspector.tsx": 1,
  "telemetry/TelemetryModule.tsx": 1,
};

test("raw <button> elements outside surface/ do not grow", () => {
  const counts = new Map(tsxFiles(root).map((path) => [relative(root, path), rawButtons(readFileSync(path, "utf8"))]));
  const problems: string[] = [];
  for (const file of [...new Set([...Object.keys(baseline), ...counts.keys()])].sort()) {
    const lines = counts.get(file) ?? [];
    const allowed = baseline[file] ?? 0;
    if (lines.length > allowed) {
      problems.push(`raw <button> in ${file} went up from ${allowed} to ${lines.length}: use <Button variant=...> from surface/Button.tsx (primary, secondary, ghost, danger) instead. lines:`);
      for (const line of lines) problems.push(`  apps/web/src/${file}:${line}`);
    } else if (lines.length < allowed) {
      problems.push(`raw <button> in ${file} went down from ${allowed} to ${lines.length}: lower its baseline in buttonRatchet.test.ts to ${lines.length}${lines.length ? "" : " (delete the entry)"}`);
    }
  }
  expect(problems.join("\n")).toBe("");
});

test("the button ratchet sees what it guards", () => {
  expect(rawButtons(`// a <button> in prose\n<button type="button">a</button>\n{/* <button> */}\n<Button>b</Button>\n  <button\n    className="x">c</button>`)).toEqual([2, 5]);
});
