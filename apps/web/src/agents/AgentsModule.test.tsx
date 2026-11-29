import "../test-dom";
// @ts-expect-error Bun supplies this module at test time; the web project does not install Bun types.
import { afterEach, expect, jest, spyOn, test } from "bun:test";
import type { ZetaClient } from "@fulcrum/zeta";
import { AgentRunDetail } from "./AgentRunDetail";
import { AgentsModule } from "./AgentsModule";
import { createAgentRunsReader, type AgentRun } from "./reads";
const { act, cleanup, fireEvent, render } = await import("@testing-library/react");

afterEach(() => { cleanup(); document.body.replaceChildren(); });

const now = Date.parse("2026-11-08T12:00:00Z");
// zeta's catalog row for a lead that is running a command (synthetic task and arguments)
const lead = { run_id: "a:1", session_id: "a", parent_run_id: null, status: "running", agent_type: "lead", description: "Lead (restart 2): fix the parser",
  accepts_follow_ups: false, turns_used: 2, tool_count: 4, current_step: 'turn 3: tool: bash {"command":"ls"}', started_at: "2026-11-08T11:58:00Z", finished_at: null, elapsed_seconds: 120 };
const settle = async () => { for (let tick = 0; tick < 20; tick++) await act(() => new Promise((resolve) => setTimeout(resolve, 0))); };

async function place(items: unknown[]) {
  const client = { features: ["agent_run_catalog_v1"], request: async (method: string) => {
    if (method === "agent_run_catalog") return { revision: "sample", data: { items } };
    throw Object.assign(new Error("test rpc error"), { code: -32601 });
  } } as unknown as ZetaClient;
  const ui = render(<AgentsModule client={client} connecting={false} retry={() => {}} readRuns={(zeta) => createAgentRunsReader(zeta, () => true)} />);
  await settle();
  return ui;
}

test("the list says what a running agent is doing in plain words, never zeta's step or its JSON", async () => {
  const ui = await place([lead]);
  const list = ui.container.querySelector(".agents-catalog")!;
  const row = list.querySelector(".agents-row")!;
  expect(row.querySelector(".agents-state")?.textContent).toBe("Running ls");
  expect(list.textContent).not.toContain("{");
  expect(list.textContent).not.toContain("turn 3");
  // the role word that repeats the profile is gone: no "lead Lead"
  expect(row.querySelector(".agents-row-title")?.textContent).toBe("(restart 2): fix the parser");
  expect(row.querySelector(".agents-profile")?.textContent).toBe("lead");
});

test("the list page has no report time while fresh, no band, and plain controls", async () => {
  const ui = await place([lead, { ...lead, run_id: "a:2", agent_type: "general", description: "check one" }]);
  const page = ui.container.textContent!;
  expect(ui.container.querySelector(".agents-head")?.textContent).toBe("Agents");
  expect(page).not.toContain("reported");
  expect(page).not.toContain("control a chat's agents");
  expect(ui.container.querySelector<HTMLInputElement>(".agents-filters input")?.placeholder).toBe("Search agents…");
  expect(page).toContain("2 agents");
  // the default profile says nothing
  expect(ui.container.querySelectorAll(".agents-profile")).toHaveLength(1);
  const states = [...ui.container.querySelectorAll(".agents-filters option")].map((option) => option.textContent);
  expect(states).toEqual(["All", "Working", "Idle", "Done", "Failed", "Stopped"]);
});

const row = (extra: Partial<AgentRun>): AgentRun => ({ runId: "a:7", sessionId: "a", parentRunId: "a:1", agentType: "worker", status: "completed",
  description: "check the release", currentStep: "completed", turnsUsed: 3, toolCount: 5, elapsedSeconds: 190, startedAt: now - 600_000, finishedAt: now - 410_000, ...extra });
const detail = (run: AgentRun) => render(<AgentRunDetail chosen={run} title="release chat" id={run.runId} client={null} reportedAt={now} refreshing={false} refresh={() => {}} />);

test("the detail keeps ids and counters behind Details until it opens", () => {
  const ui = detail(row({ reply: "All **3** checks pass." }));
  const head = () => ui.container.querySelector(".agents-run-head")!.textContent!;
  for (const hidden of ["a:7", "tool calls", "turns", "parent run"]) expect(head()).not.toContain(hidden);
  expect(head()).toContain("Done · 3m 10s");
  // the reply reads as markdown, not its source
  expect(head()).toContain("All 3 checks pass.");
  fireEvent.click(ui.getByRole("button", { name: "Details" }));
  for (const shown of ["a:7", "tool calls", "turns", "parent run"]) expect(head()).toContain(shown);
});

test("a failed run says why it stopped, the line the chat card shows", () => {
  const ui = detail(row({ status: "failed", reply: "agent error: provider HTTP 400: synthetic" }));
  expect(ui.container.querySelector(".agents-run-error")?.textContent).toBe("agent error: provider HTTP 400: synthetic");
  expect(ui.container.querySelector(".agents-run-head .agents-state")?.textContent).toBe("Stopped with an error");
});

test("a paused run stops counting at the pause and says how long it has been paused", async () => {
  jest.useFakeTimers();
  let clock = now;
  const time = spyOn(Date, "now").mockImplementation(() => clock);
  // worked 10 min, then the provider went away 14 min ago; zeta's own number for it is wall time since the start
  const paused = row({ status: "suspended", currentStep: "suspended: provider unavailable, retrying", finishedAt: undefined, startedAt: now - 24 * 60_000, elapsedSeconds: 24 * 60,
    retry: { state: "retrying", startedAt: now - 14 * 60_000, deadlineAt: now + 3_600_000, nextAt: now + 40_000 } });
  const ui = detail(paused);
  const meta = () => ui.container.querySelector(".agents-run-head")?.textContent;
  try {
    await act(async () => {});
    expect(meta()).toContain("10m 0s");
    expect(meta()).toContain("paused for 14 min");
    await act(async () => { clock += 5000; jest.advanceTimersByTime(5000); });
    expect(meta()).toContain("10m 0s");
  } finally { ui.unmount(); time.mockRestore(); jest.useRealTimers(); }
});

// a deep link from a session's child list names a run in a chat whose runs the first read did not carry (synthetic)
async function linked(runsOf: (root?: string) => unknown[]) {
  history.pushState(null, "", `/agents/a/${encodeURIComponent("a:13")}`);
  const roots: (string | undefined)[] = [];
  const client = { features: ["agent_run_catalog_v1"], request: async (method: string, params: { root_session_id?: string }) => {
    if (method !== "agent_run_catalog") throw Object.assign(new Error("test rpc error"), { code: -32601 });
    roots.push(params.root_session_id);
    return { revision: "sample", data: { items: runsOf(params.root_session_id) } };
  } } as unknown as ZetaClient;
  const ui = render(<AgentsModule client={client} connecting={false} retry={() => {}} readRuns={(zeta) => createAgentRunsReader(zeta, () => true)} />);
  await settle();
  return { ui, roots };
}
const other = { ...lead, run_id: "b:1", session_id: "b", description: "another chat's run" };
const child = { ...lead, run_id: "a:13", session_id: "a", status: "completed", agent_type: "worker", description: "check the linked item", current_step: "completed", finished_at: "2026-11-08T11:59:00Z" };

test("a link to a run in a chat the list did not read opens that run", async () => {
  try {
    const { ui, roots } = await linked((root) => root === "a" ? [child] : [other]);
    expect(ui.container.querySelector(".agents-run-head h2")?.textContent).toBe("check the linked item");
    expect(roots).toEqual([undefined, "a"]);
  } finally { history.pushState(null, "", "/"); }
});

test("a link to a run its chat does not have says so and links to the chat", async () => {
  try {
    const { ui } = await linked((root) => root === "a" ? [] : [other]);
    const detail = ui.container.querySelector(".agents-detail")!;
    expect(detail.textContent).toContain("This agent run is not available.");
    expect(detail.querySelector("a.ui-button")?.textContent).toBe("Open chat");
  } finally { history.pushState(null, "", "/"); }
});
