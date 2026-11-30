// @ts-expect-error Bun supplies this module at test time; the web project does not install Bun types.
import { expect, test } from "bun:test";
import { agentStateWord, doingLine, span, taskText } from "./doing";
import type { AgentRun } from "./reads";

const now = Date.parse("2026-11-08T00:00:00Z");
const run = (status: AgentRun["status"], currentStep?: string, extra: Partial<AgentRun> = {}) => ({ status, currentStep, ...extra });

// zeta's step texts (agent/runner.py, core/agent_state.py, agent/run_consumer.py; synthetic arguments)
test.each([
  [run("running", 'turn 3: tool: bash {"command":"bun test"}'), "Running bun test"],
  [run("running", 'turn 1: tool: read {"limit":40,"path":"/repo/src/app.ts"}'), "Reading app.ts"],
  [run("running", 'turn 2: tool: github__create_issue {"title":"bug"}'), "Using create issue (github)"],
  [run("running", 'turn 2: tool: achilles__list_books {"status":"done"}'), "Using list books"],
  // zeta cut the step at its bound: the JSON does not parse, the tool still reads
  [run("running", 'turn 2: tool: bash {"command":"echo aaaa'), "Running a command"],
  [run("running", "turn 2: approval pending: write"), "Waiting for your approval to write a file"],
  [run("running", "turn 2: approval pending: bash"), "Waiting for your approval to run a command"],
  [run("running", "turn 2: approval pending: run_background"), "Waiting for your approval to start in the background"],
  [run("running", "turn 2: rate-limited until 14:05 (provider asks 3m); checking again in 1m"), "Paused: rate limited until 14:05"],
  [run("running", "turn 1: thinking"), "Thinking"],
  [run("running", "starting"), "Starting"],
  [run("finishing", "finishing"), "Finishing up"],
  [run("running", "running follow-up"), "Working on a follow-up"],
  [run("idle", "idle, waiting for follow-up"), "Waiting for a follow-up"],
  [run("completed", "completed", { elapsedSeconds: 190 }), "Done · 3 min"],
  [run("completed", "completed", { elapsedSeconds: 40 }), "Done"],
  [run("failed", "failed"), "Stopped with an error"],
  [run("failed", "lost"), "Stopped: its zeta process exited"],
  [run("canceled", "canceled"), "Stopped"],
  [run("suspended", "suspended"), "Paused when its chat closed"],
  [run("suspended", "suspended (parent crashed)"), "Paused: zeta stopped unexpectedly"],
  [run("running", "turn 2: approval pending: edit", { waiting: "needs approval" }), "Waiting for your approval to edit a file"],
  [run("running", "needs approval", { waiting: "needs approval" }), "Waiting for your approval"],
  [run("running", "continue?", { waiting: "needs input" }), "Waiting for your answer"],
  [run("suspended", "suspended: provider unavailable, retrying", { retry: { state: "retrying", startedAt: now, deadlineAt: now + 3_600_000, nextAt: now + 40_000 } }),
    "Paused: model provider unavailable · retries in 40s"],
  [run("suspended", "suspended: provider unavailable", { retry: { state: "stopped", startedAt: now, deadlineAt: now } }), "Paused: model provider unavailable · stopped retrying"],
])("doingLine %j", (row: Parameters<typeof doingLine>[0], words: string) => {
  const line = doingLine(row, now);
  expect(line).toBe(words);
  expect(line).not.toMatch(/[{}]|turn \d/);
});

test("one state word per run, and never \"canceled\" for a run the user stopped", () => {
  expect([run("running"), run("finishing"), run("idle"), run("completed"), run("failed"), run("canceled"), run("suspended"), run("waiting"),
    run("running", "", { waiting: "needs input" }), run("unknown"), run("running", "turn 2: rate-limited until 14:05 (provider asks 3m)"),
    run("running", "subscription limit until 16:00; account x")].map(agentStateWord))
    .toEqual(["Working", "Working", "Idle", "Done", "Failed", "Stopped", "Paused", "Needs you", "Needs you", "Unknown", "Paused", "Paused"]);
});

test("the task drops a leading role word that repeats the profile", () => {
  expect(taskText({ agentType: "lead", description: "Lead (restart 2): fix X" })).toBe("(restart 2): fix X");
  expect(taskText({ agentType: "worker", description: "worker: add tests" })).toBe("add tests");
  // a word that only starts with the profile stays
  expect(taskText({ agentType: "lead", description: "leading the parser fix" })).toBe("leading the parser fix");
  expect(taskText({ agentType: "lead", description: "lead" })).toBe("lead");
});

test.each([[0, "under a minute"], [14 * 60_000 + 5000, "14 min"], [125 * 60_000, "2 h 5 min"], [120 * 60_000, "2 h"], [72 * 3_600_000, "3 days"]])(
  "span %p", (ms: number, words: string) => { expect(span(ms)).toBe(words); });
