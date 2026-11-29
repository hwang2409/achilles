import { expect, test } from "bun:test";
import * as grouping from "./groupAgentRuns";
import { groupAgentRuns, type RunBranch } from "./groupAgentRuns";
import type { AgentRun } from "./reads";

const row = (runId: string, parentRunId: string | null, startedAt: number | undefined, sessionId = "alpha", extra: Partial<AgentRun> = {}): AgentRun => ({ runId, parentRunId, sessionId, startedAt, status: "running", ...extra });
const done = (runId: string, startedAt: number | undefined, sessionId = "alpha", parentRunId: string | null = null) => row(runId, parentRunId, startedAt, sessionId, { status: "completed" });
const pack = (nodes: RunBranch[]) => nodes.map((node) => [node.run.runId, node.depth, node.missingParent]);
const view = (rows: AgentRun[]) => groupAgentRuns(rows).map((lane) => [lane.sessionId, pack(lane.direct), pack(lane.detached)]);

test.each([
  ["empty", [], []],
  ["direct and nested newest first, stable sibling tie", [row("q", "r", 3), row("r", null, 2), row("p", "r", 3), row("z", null, 4)], [["alpha", [["z", 0, false], ["r", 0, false], ["p", 1, false], ["q", 1, false]], []]]],
  ["needs you, working, failed, then newest; a branch ranks by its most urgent run",
    [done("new", 9), row("work", null, 1), row("ask", null, 2, "alpha", { waiting: "needs approval" }), row("bad", null, 3, "alpha", { status: "failed" }),
      done("old", 0), row("deep", "old", 5)],
    [["alpha", [["ask", 0, false], ["work", 0, false], ["old", 0, false], ["deep", 1, false], ["bad", 0, false], ["new", 0, false]], []]]],
  ["unknown start times keep one order by run id", [done("b", undefined), done("a", undefined), done("c", 1)], [["alpha", [["c", 0, false], ["a", 0, false], ["b", 0, false]], []]]],
  ["a chat at work comes before a newer finished one; an old failure does not lift its chat",
    [done("x", 9, "late"), row("y", null, 1, "busy"), row("z", null, 0, "fail", { status: "failed" })],
    [["busy", [["y", 0, false]], []], ["late", [["x", 0, false]], []], ["fail", [["z", 0, false]], []]]],
  ["parent in another root stays absent", [row("same", null, 2, "beta"), row("child", "same", 2), row("leaf", "child", 1)], [["alpha", [], [["child", 0, true], ["leaf", 1, false]]], ["beta", [["same", 0, false]], []]]],
  ["newest group first; a bad cycle is never direct", [row("b", "a", 1), row("a", "b", 1), row("z", null, 3, "beta")], [["beta", [["z", 0, false]], []], ["alpha", [], [["a", 0, true], ["b", 1, false]]]]],
] as const)("%s independent of row permutation", (_name, rows, expected) => {
  const permutations = (input: AgentRun[]): AgentRun[][] => !input.length ? [[]] : input.flatMap((item, i) => permutations(input.filter((_, j) => i !== j)).map((rest) => [item, ...rest]));
  for (const order of permutations([...rows])) expect(view(order)).toEqual(expected);
});

test("a chat's summary counts its runs by state word", () => {
  const { runSummary } = grouping;
  const rows = [...Array.from({ length: 31 }, (_, index) => done(`d${index}`, index)), row("f", null, 40, "alpha", { status: "failed" })];
  expect(runSummary(rows)).toBe("32 agents · 31 done · 1 failed");
  expect(runSummary([row("a", null, 1), row("b", null, 2, "alpha", { waiting: "needs input" }), row("c", null, 3, "alpha", { currentStep: "turn 2: rate-limited until 14:05 (x)" })]))
    .toBe("3 agents · 1 needs you · 1 working · 1 paused");
  expect(runSummary([done("a", 1)])).toBe("1 agent · 1 done");
});
