import "../test-dom";
import { afterEach, expect, test } from "bun:test";
import { act, cleanup, render } from "@testing-library/react";
import { createRunStore } from "@fulcrum/core";
import type { ZetaClient } from "@fulcrum/zeta";
import type { ActiveChatOwner, ActiveChatSnapshot } from "../chat/activeChatOwner";
import { pageDestination } from "../layout/destinations";
import { connectionView } from "../layout/Status";
import type { Connection, ConnectionState } from "../zeta/connection";
import type { PageDetail, PageDetailOwner } from "./pageDetailOwner";
import { PageWorkspace } from "./PageWorkspace";

const realFetch = globalThis.fetch;
afterEach(() => { cleanup(); document.body.replaceChildren(); globalThis.fetch = realFetch; });

test("the page's chat finishing a tool reads the page again, and the frame stays until the revision changes", async () => {
  globalThis.fetch = (async (input: RequestInfo | URL) => String(input).endsWith("/credential") ? Response.json({ credential: "synthetic" }) : Response.json({})) as typeof fetch;
  const store = createRunStore((flush) => flush());
  const chat: ActiveChatSnapshot = { phase: "ready", pageId: "p-1", sessionId: "s-1", store, access: "controller", canWrite: true, rebind: false,
    pendingApprovalMode: null, settingsUnknown: false, model: null, cwd: null, title: "chat", autoTitle: "chat", sent: true };
  const owner = { getSnapshot: () => chat, subscribe: () => () => {}, select() {}, retry() {} } as unknown as ActiveChatOwner;
  const state: ConnectionState = { phase: "connected", authority: "controller" };
  const connection = { state, client: { features: [], request: async () => ({}) } as unknown as ZetaClient, startCommand: "zeta serve",
    subscribe: () => () => {}, retryNow() {}, takeControl: async () => null } as Connection;
  let reloads = 0;
  const detail = { reload: () => { reloads++; } } as unknown as PageDetailOwner;
  const page = (version: number): PageDetail => ({ id: "p-1", route: "/p", title: "Synthetic page", zeta_session_id: "s-1", archived_at: null, create_mode: false,
    failing_jobs: 0, approval_mode: null, workspace: null, code: { version, digest: "d" }, unsupported_format: null });
  const view = (version: number, phase: "loading" | "ready") => <PageWorkspace item={pageDestination("p-1", "Synthetic page")} page={page(version)} phase={phase}
    detail={detail} close={() => {}} chat={{ owner, connection, view: connectionView(state), keys: { enterSends: true, vim: false } }} />;

  const ui = render(view(1, "ready"));
  await act(async () => {});
  const first = ui.container.querySelector("iframe");
  expect(first).not.toBeNull();
  expect(reloads).toBe(0);

  const call = { id: "t-1", name: "achilles__write_page", arguments: {} };
  await act(async () => {
    store.dispatch({ type: "tool_start", tool_call: call });
    store.dispatch({ type: "tool_end", tool_call: call, tool_result: { tool_call_id: call.id, content: "revision 2", is_error: false } });
  });
  expect(reloads).toBe(1);
  // the read is in flight: the old revision's document is the same element, not a loading state
  ui.rerender(view(1, "loading"));
  expect(ui.container.querySelector("iframe")).toBe(first);
  ui.rerender(view(2, "ready"));
  await act(async () => {});
  expect(ui.container.querySelector("iframe")).not.toBe(first);
  expect(ui.container.querySelector("iframe")).not.toBeNull();
  store.dispose();
});
