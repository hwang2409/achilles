import "../test-dom";
import { afterEach, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import type { PageDetail } from "./pageDetailOwner";
import { HistoryPanel, TOOL_RESTORE_REASON } from "./HistoryPanel";

const realFetch = globalThis.fetch;
afterEach(() => { cleanup(); document.body.replaceChildren(); globalThis.fetch = realFetch; });

const page = (createMode = false): PageDetail => ({ id: "p1", route: "/p1", title: "Reading list", zeta_session_id: null, archived_at: null, create_mode: createMode,
  failing_jobs: 0, approval_mode: null, workspace: null, code: { version: 2, digest: "d" }, unsupported_format: null });
type Call = { url: string; method: string; body: unknown; auth: string | null };

/**
 * A fake achilles holding one page's code revisions. A restore appends a copy and makes it active, but only when the
 * caller's `expected_version` is still the active one (409 otherwise), like `PageStore.restore_code`.
 */
function fakeHistory(revisions: { version: number; failed?: boolean }[], active: number, tools: object[] = []) {
  const calls: Call[] = [];
  const state = { revisions, active };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, method, body, auth: new Headers(init?.headers).get("authorization") });
    if (url.endsWith("/credential")) return Response.json({ credential: "synthetic-page-bearer" });
    if (url.endsWith("/versions")) {
      return Response.json({
        code: [...state.revisions].reverse().map((row) => ({ version: row.version, created_at: "2026-12-01T10:00:00Z", active: row.version === state.active,
          failed: Boolean(row.failed), stale: false, restored_from: null })),
        tools,
      });
    }
    if (url.endsWith("/code/restore")) {
      if (body.expected_version !== state.active) return Response.json({ error: { hint: "the page changed" } }, { status: 409 });
      const version = state.revisions.length + 1;
      state.revisions.push({ version });
      state.active = version;
      return Response.json({ version, revision: version });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { calls, state };
}

test("history lists revisions with one current, no restore on a failed build, and reads with the page's bearer", async () => {
  const server = fakeHistory([{ version: 1, failed: true }, { version: 2 }], 2);
  const ui = render(<HistoryPanel page={page()} close={() => {}} changed={() => {}} />);
  await waitFor(() => expect(ui.getByText("Revision 2")).toBeTruthy());
  expect(ui.getByRole("dialog", { name: "History" }).textContent).toContain("Restore adds a new revision. Nothing is deleted.");
  expect(ui.getAllByText("current")).toHaveLength(1);
  expect(ui.getByText("build failed")).toBeTruthy();
  expect(ui.queryByRole("button", { name: "Restore revision 1" })).toBeNull();
  expect(server.calls.find((call) => call.url.endsWith("/versions"))?.auth).toBe("Bearer synthetic-page-bearer");
});

test("without create mode, tool restore is locked with the reason shown and code restore stays", async () => {
  fakeHistory([{ version: 1 }, { version: 2 }], 2, [
    { name: "add_book", version: 2, created_at: "2026-12-01T10:00:00Z", active: true, restored_from: null },
    { name: "add_book", version: 1, created_at: "2026-12-01T09:00:00Z", active: false, restored_from: null },
  ]);
  const ui = render(<HistoryPanel page={page(false)} close={() => {}} changed={() => {}} />);
  await waitFor(() => expect(ui.getByText(TOOL_RESTORE_REASON)).toBeTruthy());
  const code = ui.getByRole("button", { name: "Restore revision 1" });
  const tool = ui.getByRole("button", { name: "Restore version 1" });
  expect(code.getAttribute("aria-disabled")).toBeNull();
  expect(tool.getAttribute("aria-disabled")).toBe("true");
  expect(tool.title).toBe(TOOL_RESTORE_REASON);
  fireEvent.click(tool);
  expect(ui.queryByText(/This adds a new version/)).toBeNull();
});

test("a restore asks first, sends the revision it showed as current, and a stale list is refused, reloaded, and can retry", async () => {
  const server = fakeHistory([{ version: 1 }, { version: 2 }], 2);
  let changed = 0;
  const ui = render(<HistoryPanel page={page()} close={() => {}} changed={() => { changed++; }} />);
  await waitFor(() => expect(ui.getByRole("button", { name: "Restore revision 1" })).toBeTruthy());
  // another tab restores meanwhile: revision 3 is now current, and this list still shows 2
  server.state.revisions.push({ version: 3 });
  server.state.active = 3;

  fireEvent.click(ui.getByRole("button", { name: "Restore revision 1" }));
  expect(ui.getByText("Restore revision 1? This adds a new revision; the current one stays in history.")).toBeTruthy();
  const restores = () => server.calls.filter((call) => call.url.endsWith("/code/restore"));
  expect(restores()).toEqual([]);
  await act(async () => { fireEvent.click(ui.getAllByRole("button", { name: "Restore" })[0]!); });
  await waitFor(() => expect(ui.getByRole("alert").textContent).toBe("The page changed since this list loaded. The list is updated; try again."));
  expect(restores().map((call) => [call.body, call.auth])).toEqual([[{ version: 1, expected_version: 2 }, "Bearer synthetic-page-bearer"]]);
  expect(server.state.revisions.map((row) => row.version)).toEqual([1, 2, 3]);
  expect(changed).toBe(1);
  expect(document.activeElement).toBe(ui.getByRole("alert"));
  // the list reads again and shows revision 3 as current
  await waitFor(() => expect(ui.getByText("Revision 3")).toBeTruthy());
  expect(ui.queryByRole("button", { name: "Restore revision 3" })).toBeNull();

  fireEvent.click(ui.getByRole("button", { name: "Restore revision 1" }));
  await act(async () => { fireEvent.click(ui.getAllByRole("button", { name: "Restore" })[0]!); });
  await waitFor(() => expect(ui.getByRole("status").textContent).toBe("Restored revision 1 as revision 4."));
  expect(restores().at(-1)?.body).toEqual({ version: 1, expected_version: 3 });
  expect(server.state.active).toBe(4);
  expect(changed).toBe(2);
});

test("Esc on an open confirm cancels the confirm, not the panel, and focus goes back to the row's Restore", async () => {
  fakeHistory([{ version: 1 }, { version: 2 }], 2);
  let closed = 0;
  const ui = render(<HistoryPanel page={page()} close={() => { closed++; }} changed={() => {}} />);
  await waitFor(() => expect(ui.getByRole("button", { name: "Restore revision 1" })).toBeTruthy());
  fireEvent.click(ui.getByRole("button", { name: "Restore revision 1" }));
  const dialog = ui.getByRole("dialog", { name: "History" });
  await act(async () => { fireEvent(dialog, new Event("cancel", { cancelable: true })); });
  expect(closed).toBe(0);
  expect(document.activeElement).toBe(ui.getByRole("button", { name: "Restore revision 1" }));
  await act(async () => { fireEvent(dialog, new Event("cancel", { cancelable: true })); });
  expect(closed).toBe(1);
});
