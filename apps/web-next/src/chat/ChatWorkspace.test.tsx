import "../test-dom";
import { afterAll, afterEach, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { createRunStore } from "@fulcrum/core";
import { fromZetaHistory, type ZetaClient } from "@fulcrum/zeta";
import { chatDestination } from "../layout/destinations";
import { connectionView } from "../layout/Status";
import type { Connection, ConnectionState } from "../zeta/connection";
import type { ActiveChatOwner, ActiveChatSnapshot } from "./activeChatOwner";
import { ChatWorkspace } from "./ChatWorkspace";

// happy-dom has no layout: give the virtual timeline's scroll box a viewport
const height = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get() { return this.matches('[data-part="timeline-scroll"]') ? 600 : height?.get?.call(this) ?? 0; } });
afterAll(() => { if (height) Object.defineProperty(HTMLElement.prototype, "clientHeight", height); else Reflect.deleteProperty(HTMLElement.prototype, "clientHeight"); });
afterEach(() => { cleanup(); document.body.replaceChildren(); localStorage.clear(); });

const call = { id: "c-1", name: "write_file", arguments: { path: "notes.md", content: "synthetic" } };

test("control moves away between render and click: approve, deny, and the account switch send nothing", async () => {
  const store = createRunStore((flush) => flush());
  for (const event of fromZetaHistory([{ event: "approval_request", request_id: "q-1", tool_call: call, delegated: false }])) store.dispatch(event);
  store.dispatch({ type: "error", error: { code: "auth_error", message: "synthetic sign-in failure" } });
  const chat: ActiveChatSnapshot = { phase: "ready", pageId: "p-1", sessionId: "s-1", store, access: "controller", canWrite: true, rebind: false,
    pendingApprovalMode: null, settingsUnknown: false, model: null, cwd: null, title: "chat", autoTitle: "chat", sent: true };
  const owner = { getSnapshot: () => chat, subscribe: () => () => {}, select() {}, retry() {} } as unknown as ActiveChatOwner;
  const rpc: string[] = [];
  const account = (id: string, current: boolean) => ({ account: id, label: id.split(":")[1], detail: null, available: true, current, default: false });
  const client = { features: [], async request(method: string) {
    rpc.push(method);
    return method === "account_list" ? { accounts: [account("codex:work", true), account("codex:spare", false)] } : {};
  } } as unknown as ZetaClient;
  let state: ConnectionState = { phase: "connected", authority: "controller" };
  const connection = { get state() { return state; }, client, startCommand: "zeta serve", subscribe: () => () => {}, retryNow() {}, takeControl: async () => null } as Connection;

  const ui = render(<div style={{ height: "600px", display: "flex", flexDirection: "column" }}>
    <ChatWorkspace item={chatDestination("s-1", "chat")} close={() => {}} replace={() => {}} owner={owner} connection={connection}
      view={connectionView(state)} keys={{ enterSends: true, vim: false }} />
  </div>);
  await act(async () => {});
  const button = (name: RegExp) => ui.getByRole("button", { name });
  const click = (name: RegExp) => act(async () => { fireEvent.click(button(name)); });
  expect(button(/^Allow once/).hasAttribute("aria-disabled")).toBe(false);
  await click(/^Switch this chat to codex:spare/);

  // another tab takes control; this tab has not rendered since
  state = { phase: "connected", authority: "observer" };
  const sent = () => rpc.filter((method) => method !== "account_list");
  await click(/^Switch to codex:spare/);
  await click(/^Allow once/);
  expect(sent()).toEqual([]);
  await click(/^Deny/);
  expect(sent()).toEqual([]);

  // control comes back: the same rendered answer goes out
  state = { phase: "connected", authority: "controller" };
  await click(/^Allow once/);
  expect(sent()).toEqual(["approve"]);
  store.dispose();
});
