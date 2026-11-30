import "../test-dom";
// @ts-expect-error Bun supplies this module at test time; the web project does not install Bun types.
import { afterEach, expect, spyOn, test } from "bun:test";
import type { ZetaClient } from "@fulcrum/zeta";
import * as connection from "../zeta/connection";
import { useMemoryActions, type MemoryActions } from "./MemoryActions";
import type { MemoryRow } from "./reads";
import { withReviews } from "../surface/testReviews";
// bun links CommonJS react-dom before this file's imports run, so it loads only after the DOM above exists.
const { act, cleanup, render: bare, within } = await import("@testing-library/react");
const render = withReviews(bare);

const BASE = "1be69f893d8d".padEnd(64, "a"), NEXT = "b".repeat(64), PROJECT = "p_9c8320f8c312a6805dc50622eaa96e96";
const row = (n: number, kind: MemoryRow["kind"] = "decision"): MemoryRow => ({ id: `m_01a2259d3abaf230bdef62ddd${n}`, kind, automatic: kind === "brief",
  accepted: kind === "brief" ? false : null, summary: `Ship the plain ${kind} ${n}. Later text stays in the body.`, sourceSession: `session-${n}`, created: Date.UTC(2026, 10, 5) });
const show = { memory: { digest: BASE, version_id: "v_before", schema_version: 1, kinds: [{ key: "brief", rendered: "x", rendered_truncated: false }] } };
const saved = { revision: NEXT, data: { format: 2, version_id: "m_version7e23c4cf" } };
// every internal word the old dialog showed; none may reach the main text
const JARGON = /base revision|target version|retained transaction|memory entr|entry id|prior action|review memory|active project context|\bm_|\bp_|1be69f893d8d|session-\d/i;

const spies: { mockRestore(): void }[] = [];
afterEach(() => { spies.splice(0).forEach((spy) => spy.mockRestore()); cleanup(); document.body.replaceChildren(); });

async function open(action: "accept" | "resolve" | "undo", rows: MemoryRow[]) {
  spies.push(spyOn(connection, "supportsRequest").mockReturnValue(true));
  const client = { features: ["project_writes_v1"], request: async (method: string) => method === "project_show" ? show : saved } as unknown as ZetaClient;
  let actions!: MemoryActions;
  function Host() {
    actions = useMemoryActions({ live: () => client, take: async () => null });
    return <><button type="button">opener</button>{actions.dialog}</>;
  }
  const ui = render(<Host />);
  const opener = ui.getByRole("button", { name: "opener" }) as HTMLButtonElement;
  const prior = action === "undo" ? { action: "resolve" as const, versionId: "m_version7e23c4cf", revision: BASE, ids: rows.map(({ id }) => id), done: "resolved 3 decisions" } : undefined;
  await act(async () => { await actions.start(opener, PROJECT, "Synthetic demo", action, action === "undo" ? [] : rows, prior); });
  const modal = await ui.findByRole("dialog");
  return { modal, dialog: within(modal) };
}

// the text a reader sees with every Details closed: the summary stays, the closed body does not
function visibleText(modal: HTMLElement) {
  const copy = modal.cloneNode(true) as HTMLElement;
  for (const details of copy.querySelectorAll("details:not([open])")) for (const child of [...details.children]) if (child.tagName !== "SUMMARY") child.remove();
  return copy.textContent ?? "";
}

test.each([
  { action: "resolve" as const, rows: [row(84), row(70), row(75)], title: "Resolve 3 decisions?", confirm: "Resolve 3 decisions" },
  { action: "accept" as const, rows: [row(82, "brief")], title: "Accept this About note?", confirm: "Accept" },
  { action: "undo" as const, rows: [row(84), row(70), row(75)], title: "Undo this change?", confirm: "Undo" },
])("the $action review speaks in notes and keeps ids in a closed Details", async ({ action, rows, title, confirm }: { action: "accept" | "resolve" | "undo"; rows: MemoryRow[]; title: string; confirm: string }) => {
  const { modal, dialog } = await open(action, rows);
  expect(dialog.getByRole("heading", { name: title })).toBeTruthy();
  expect(dialog.getByRole("button", { name: confirm })).toBeTruthy();
  const text = visibleText(modal);
  expect(text).not.toMatch(JARGON);
  expect(text).toContain("Synthetic demo");
  if (action !== "undo") for (const { summary } of rows) expect(text).toContain(summary.split(". ")[0]!);
  else expect(text).toContain("Resolved 3 decisions");
  const details = modal.querySelector("details");
  expect(details?.open).toBe(false);
  expect(details?.querySelector("summary")?.textContent).toBe("Details");
  const hidden = details?.textContent ?? "";
  expect(hidden).toContain(PROJECT);
  expect(hidden).toContain("1be69f893d8d");
  for (const { id } of rows) expect(hidden).toContain(id);
  if (action === "undo") expect(hidden).toContain("m_version7e23c4cf");
  else expect(hidden).toContain(rows[0]!.sourceSession!);
});

test("a mixed resolve says notes, and the proof names what the user checked", async () => {
  const { modal, dialog } = await open("resolve", [row(1), row(2, "backlog")]);
  expect(dialog.getByRole("heading", { name: "Resolve 2 notes?" })).toBeTruthy();
  expect(dialog.getByRole("checkbox", { name: "I checked these notes" })).toBeTruthy();
  expect(visibleText(modal)).not.toMatch(JARGON);
});
