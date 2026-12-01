import { expect, test } from "bun:test";
import { createRunStore } from "@fulcrum/core";
import type { ZetaClient } from "@fulcrum/zeta";
import type { ActiveChatSnapshot } from "../chat/activeChatOwner";
import type { Connection, ConnectionState } from "../zeta/connection";
import { createChatCreationOwner } from "./chatCreation";
import { MAYBE_SENT } from "./composer-machine";
import { mountComposer } from "./composerOwner";

function fixture(pageId: string, { existing = false, failRegister = false, mappedElsewhere = false, existingMapping = false } = {}) {
  const id = `session-${pageId}`;
  const store = createRunStore((flush) => flush());
  const ready = (sessionId = id): ActiveChatSnapshot => ({ phase: "ready", pageId, sessionId, store, access: "controller", canWrite: true,
    rebind: false, pendingApprovalMode: null, settingsUnknown: false, model: null, cwd: null, title: "new chat", autoTitle: "new chat", sent: false });
  let chat = existing ? ready() : { phase: "empty", pageId } as ActiveChatSnapshot;
  const selections = new Set<() => void>(), sockets = new Set<() => void>();
  const subscribe = (listeners: Set<() => void>) => (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
  const activeChat = {
    getSnapshot: () => chat,
    subscribe: subscribe(selections),
    select(target: { pageKey: string; sessionId?: string | null } | null) {
      chat = target?.sessionId ? ready(target.sessionId) : { phase: "empty", pageId };
      for (const listener of [...selections]) listener();
    },
  };
  const rpc: [string, Record<string, unknown>][] = [];
  let failSend = false;
  const client = { features: [], async request(method: string, params: Record<string, unknown>) {
    rpc.push([method, params]);
    if (method === "new_session") return { session: { session_id: id } };
    if (method === "session_settings") return { approval_mode: "allow" };
    if (method === "send") { if (failSend) throw new Error("socket closed"); return { accepted: true }; }
    if (method === "abort") return {};
    throw new Error(`unexpected ${method}`);
  } } as unknown as ZetaClient;
  let online: ZetaClient | null = client;
  let authority: "controller" | "observer" = "controller";
  const connection = {
    get client() { return online; },
    get state(): ConnectionState { return online ? { phase: "connected", authority } : { phase: "connecting", attempt: 1, lost: true }; },
    subscribe: subscribe(sockets),
  } as Connection;
  let mappingWrites = 0;
  const request = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/credential")) return Response.json({ credential: "synthetic" });
    if (url.endsWith("/chats") && init?.method === "POST") {
      if (failRegister) { failRegister = false; return new Response(null, { status: 503 }); }
      return new Response(null, { status: 201 });
    }
    if (url.endsWith("/session")) {
      mappingWrites++;
      expect(JSON.parse(String(init?.body)).expected_session_id).toBeNull();
      return mappedElsewhere ? Response.json({ session_id: "other-chat" }, { status: 409 }) : new Response(null, { status: 204 });
    }
    if (url === `/api/pages/${pageId}`) return Response.json({ workspace: "/synthetic", zeta_session_id: existingMapping ? "other-chat" : null });
    if (url.startsWith("/api/chats/") && init?.method === "PATCH") return new Response(null, { status: 204 });
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;
  const creation = createChatCreationOwner(localStorage, request);
  return { rpc, id, store, selections, sockets, activeChat, creation, get mappingWrites() { return mappingWrites; },
    mount: (sessionId = existing ? id : null) => mountComposer(activeChat, { pageId, sessionId }, { connection, request, creation }),
    network(mode: "offline" | "observer" | "controller") {
      online = mode === "offline" ? null : client;
      authority = mode === "observer" ? "observer" : "controller";
      failSend = !online;
      for (const listener of [...sockets]) listener();
    },
    loseReply() { failSend = true; },
  };
}

test("first send: a blank draft creates nothing; a register failure retains the row and retries the same session", async () => {
  const f = fixture("composer-create", { failRegister: true });
  const slot = f.mount();
  let attached: ReturnType<typeof f.mount> | undefined;
  try {
    slot.delivery.edit("   ");
    await slot.delivery.submit();
    expect(f.rpc).toEqual([]);
    slot.delivery.edit("first prompt");
    await slot.delivery.submit();
    expect(slot.delivery.getModel().queue).toMatchObject([{ text: "first prompt", failed: "could not save chat (503)" }]);
    expect(f.creation.status("composer-create").pending?.sessionId).toBe(f.id);
    await slot.delivery.retry(1);
    expect(f.rpc.map(([method]) => method)).toEqual(["new_session", "session_settings", "send"]);
    expect(f.rpc[2][1]).toMatchObject({ session_id: f.id, text: "first prompt" });
    attached = f.mount(f.id);
    expect(attached.delivery).toBe(slot.delivery);
    expect(attached.delivery.getModel().queue).toEqual([]);
  } finally { slot.dispose(); attached?.dispose(); }
  expect([f.selections.size, f.sockets.size]).toEqual([0, 0]);
});

test("a competing mapping never receives the new-chat prompt", async () => {
  const f = fixture("composer-mapping", { mappedElsewhere: true });
  const slot = f.mount();
  try {
    slot.delivery.edit("first prompt");
    await slot.delivery.submit();
    expect(f.activeChat.getSnapshot()).toMatchObject({ sessionId: "other-chat" });
    expect(f.rpc.map(([method]) => method)).toEqual(["new_session", "session_settings"]);
    expect(slot.delivery.getModel().queue).toMatchObject([{ text: "first prompt", failed: "another tab opened this page before the message was sent" }]);
    expect(localStorage.getItem("achilles:unsent:other-chat")).toBeNull();
  } finally { slot.dispose(); }
});

test("socket loss and observer reconnect do not resend; explicit retry keeps the same id", async () => {
  const f = fixture("composer-reconnect", { existing: true });
  const slot = f.mount();
  try {
    f.loseReply();
    slot.delivery.edit("send once");
    await slot.delivery.submit();
    const sentId = f.rpc[0][1].delivery_id;
    expect(slot.delivery.getModel().queue).toMatchObject([{ held: sentId, failed: MAYBE_SENT }]);
    f.network("offline");
    f.network("observer");
    expect(slot.delivery.getModel().state).toBe("read-only");
    await slot.delivery.stop();
    f.network("controller");
    expect(f.rpc).toHaveLength(1);
    await slot.delivery.retry(1);
    expect(f.rpc).toEqual([["send", f.rpc[0][1]], ["send", f.rpc[0][1]]]);
    expect(slot.delivery.getModel().queue).toEqual([]);
  } finally { slot.dispose(); }
});

test("an empty selection cannot replace an existing home mapping", async () => {
  const f = fixture("composer-occupied-mapping", { existingMapping: true });
  const slot = f.mount();
  try {
    slot.delivery.edit("first prompt");
    await slot.delivery.submit();
    expect(f.mappingWrites).toBe(0);
    expect(f.rpc.map(([method]) => method)).toEqual(["new_session", "session_settings", "send"]);
    expect(f.rpc[2][1]).toMatchObject({ session_id: f.id, text: "first prompt" });
  } finally { slot.dispose(); }
});
