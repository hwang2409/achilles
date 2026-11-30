import "../test-dom";
// @ts-expect-error Bun supplies this module at test time; the web project does not install Bun types.
import { afterEach, expect, jest, spyOn, test } from "bun:test";
import type { ZetaClient } from "@fulcrum/zeta";
import { AgentRunDetail } from "./AgentRunDetail";
import { AgentsModule } from "./AgentsModule";
import type { ChildControls } from "./childControls";
import { createAgentRunsReader, type AgentRun } from "./reads";
import { withReviews } from "../surface/testReviews";
const { act, cleanup, fireEvent, render: bare } = await import("@testing-library/react");
const render = withReviews(bare);

afterEach(() => { cleanup(); document.body.replaceChildren(); });

const now = Date.parse("2026-11-08T12:00:00Z");
// zeta's catalog row for a lead that is running a command (synthetic task and arguments)
const lead = { run_id: "a:1", session_id: "a", parent_run_id: null, status: "running", agent_type: "lead", description: "Lead (restart 2): fix the parser",
  accepts_follow_ups: false, turns_used: 2, tool_count: 4, current_step: 'turn 3: tool: bash {"command":"ls"}', started_at: "2026-11-08T11:58:00Z", finished_at: null, elapsed_seconds: 120 };
const settle = async () => { for (let tick = 0; tick < 20; tick++) await act(() => new Promise((resolve) => setTimeout(resolve, 0))); };

// pages: zeta's catalog pages in order, each but the last with a continuation
async function place(...pages: unknown[][]) {
  const client = { features: ["agent_run_catalog_v1"], request: async (method: string, params: { cursor?: string }) => {
    const at = params.cursor ? Number(params.cursor) : 0;
    if (method === "agent_run_catalog") return { revision: "sample", data: { items: pages[at], ...(at + 1 < pages.length && { next_cursor: String(at + 1) }) } };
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
  // one time format: the doing line says how long, the meta line does not say it again another way
  expect(head()).toContain("Done · 3 min");
  expect(head()).not.toContain("3m 10s");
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

// one chat ran 100 agents (one failed, one still working); another ran 3, all done (synthetic)
const batch = (session: string, count: number, status = "completed") => Array.from({ length: count }, (_, index) => ({ ...lead, run_id: `${session}:${index}`, session_id: session,
  status, agent_type: "general", description: `check item ${index}`, current_step: status, started_at: new Date(now - (200 - index) * 60_000).toISOString(),
  finished_at: status === "completed" ? new Date(now - (199 - index) * 60_000).toISOString() : null }));
const groups = (ui: ReturnType<typeof render>) => [...ui.container.querySelectorAll<HTMLButtonElement>(".agents-lane-head")];

test("every chat shows on first load, as one summary line that opens and closes", async () => {
  const busy = [...batch("a", 98), { ...batch("a", 99)[98]!, status: "failed", current_step: "failed" }, { ...batch("a", 100, "running")[99]! }];
  // zeta pages one chat's runs before the next chat's: the second chat is on the second page
  const ui = await place(busy, batch("b", 3));
  expect(ui.container.querySelectorAll(".agents-lane")).toHaveLength(2);
  const [first, second] = groups(ui);
  // the chat with a run at work comes first and is open; the small finished one is open too
  expect(first?.textContent).toContain("100 agents · 1 working · 98 done · 1 failed");
  expect(first?.getAttribute("aria-expanded")).toBe("true");
  expect(second?.textContent).toContain("3 agents · 3 done");
  expect(second?.getAttribute("aria-expanded")).toBe("true");
  // inside: the working run, then the failed one, then the newest
  const titles = [...ui.container.querySelectorAll(`#${CSS.escape(first!.getAttribute("aria-controls")!)} .agents-row-title`)].map((title) => title.textContent);
  expect(titles.slice(0, 3)).toEqual(["check item 99", "check item 98", "check item 97"]);
  // the default profile says nothing
  expect(ui.container.textContent).not.toContain("general");
  fireEvent.click(first!);
  expect(first?.getAttribute("aria-expanded")).toBe("false");
  expect(first?.getAttribute("aria-controls")).toBeNull();
  expect(ui.container.querySelectorAll(".agents-row")).toHaveLength(3);
});

test("a big finished batch starts closed: its summary, no rows", async () => {
  const ui = await place([...batch("a", 31), { ...batch("a", 32)[31]!, status: "failed", current_step: "failed" }], batch("b", 2));
  const [big] = groups(ui).filter((group) => group.textContent!.includes("32 agents"));
  expect(big?.textContent).toContain("32 agents · 31 done · 1 failed");
  expect(big?.getAttribute("aria-expanded")).toBe("false");
  expect(ui.container.querySelectorAll(".agents-row")).toHaveLength(2);
  fireEvent.click(big!);
  expect(ui.container.querySelectorAll(".agents-row")).toHaveLength(34);
});

test("a run held at a rate limit reads Paused, and its time stops", async () => {
  const held = { ...lead, current_step: "turn 2: rate-limited until 14:05 (provider asks 3m); checking again in 1m" };
  const ui = await place([held]);
  const row = ui.container.querySelector(".agents-row")!;
  expect(row.querySelector(".agents-elapsed")).toBeNull();
  expect(row.querySelector(".agents-state")?.textContent).toBe("Paused: rate limited until 14:05");
  expect(ui.container.querySelector(".agents-lane-head")?.textContent).toContain("1 paused");
});

test("the detail of a run whose cancel is under way stays when the run leaves the chat's read", () => {
  const run = row({ status: "running", finishedAt: undefined, currentStep: "turn 1: thinking" });
  const props = { title: "release chat", id: run.runId, client: null, reportedAt: now, refreshing: false, refresh: () => {}, controls: {} as ChildControls };
  const ui = render(<AgentRunDetail chosen={run} {...props} />);
  expect(ui.getByRole("button", { name: "cancel run" })).toBeTruthy();
  ui.rerender(<AgentRunDetail chosen={undefined} {...props} />);
  expect(ui.queryByRole("button", { name: "cancel run" })).not.toBeNull();
  // another run's link does not keep it
  ui.rerender(<AgentRunDetail chosen={undefined} {...props} id="a:8" />);
  expect(ui.queryByRole("button", { name: "cancel run" })).toBeNull();
});
