import "../test-dom";
import { afterAll, afterEach, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { createRunStore } from "@fulcrum/core";
import { fromZetaHistory, type ZetaClient } from "@fulcrum/zeta";
import { draftStore } from "../composer/draftStore";
import { chatDestination, newChat } from "../layout/destinations";
import { connectionView } from "../layout/Status";
import type { Connection, ConnectionState } from "../zeta/connection";
import type { ActiveChatOwner, ActiveChatSnapshot } from "./activeChatOwner";
import { ChatWorkspace } from "./ChatWorkspace";

// happy-dom has no layout: give the virtual timeline's scroll box a viewport
const height = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get() { return this.matches('[data-part="timeline-scroll"]') ? 600 : height?.get?.call(this) ?? 0; } });
afterAll(() => { if (height) Object.defineProperty(HTMLElement.prototype, "clientHeight", height); else Reflect.deleteProperty(HTMLElement.prototype, "clientHeight"); });
// the draft store is the app's one store: a new chat's draft must not reach other test files
afterEach(() => { cleanup(); document.body.replaceChildren(); draftStore.set("new:home", ""); localStorage.clear(); });

const call = { id: "c-1", name: "write_file", arguments: { path: "notes.md", content: "synthetic" } };

test("control moves away between render and click: approve, deny, and the account switch send nothing", async () => {
  const store = createRunStore((flush) => flush());
  for (const event of fromZetaHistory([{ event: "approval_request", request_id: "q-1", tool_call: call, delegated: false }])) store.dispatch(event);
  store.dispatch({ type: "error", error: { code: "auth_error", message: "synthetic sign-in failure" } });
  const chat: ActiveChatSnapshot = { phase: "ready", pageId: "p-1", sessionId: "s-1", store, access: "controller", canWrite: true, rebind: false,
    approvalMode: null, model: null, cwd: null, title: "chat", autoTitle: "chat", sent: true };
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
    <ChatWorkspace open={() => {}} item={chatDestination("s-1", "chat")} close={() => {}} replace={() => {}} owner={owner} connection={connection}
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

test("Enter while a new chat opens queues the text and says it waits; nothing sends before then", async () => {
  let chat: ActiveChatSnapshot = { phase: "loading", slow: false, previous: null };
  const listeners = new Set<() => void>();
  const owner = { getSnapshot: () => chat, subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); },
    select() {}, retry() {} } as unknown as ActiveChatOwner;
  const rpc: string[] = [];
  const client = { features: [], async request(method: string) { rpc.push(method); return {}; } } as unknown as ZetaClient;
  const state: ConnectionState = { phase: "connected", authority: "controller" };
  const connection = { state, client, startCommand: "zeta serve", subscribe: () => () => {}, retryNow() {}, takeControl: async () => null } as Connection;

  const ui = render(<div style={{ height: "600px", display: "flex", flexDirection: "column" }}>
    <ChatWorkspace open={() => {}} item={newChat} close={() => {}} replace={() => {}} owner={owner} connection={connection}
      view={connectionView(state)} keys={{ enterSends: true, vim: false }} />
  </div>);
  await act(async () => {});
  const box = ui.getByRole("textbox", { name: "Message zeta" }) as HTMLTextAreaElement;
  await act(async () => { fireEvent.change(box, { target: { value: "typed while opening" } }); });
  await act(async () => { fireEvent.keyDown(box, { key: "Enter" }); });
  expect(document.getElementById(box.getAttribute("aria-describedby")!)?.textContent).toBe("sends when the chat opens");
  expect(ui.getByRole("list", { name: "Submitted messages" }).textContent).toContain("typed while opening");
  expect(box.value).toBe("");
  expect(rpc).toEqual([]);
  // the new chat's queue is the app's one owner: the row must not reach other test files
  await act(async () => { fireEvent.click(ui.getByRole("button", { name: /^Cancel message/ })); });
  expect(ui.queryByRole("list", { name: "Submitted messages" })).toBeNull();
});
