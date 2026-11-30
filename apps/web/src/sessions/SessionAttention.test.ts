import "../test-dom";
import { afterEach, expect, test } from "bun:test";
import { createElement } from "react";
import type { ZetaClient } from "@fulcrum/zeta";
import { createSessionsReader, type SessionRow } from "./reads";
import type { Chat } from "../surface/AgentNavAdapter";

// after test-dom: React must see the registered DOM.
const { cleanup, render, screen, within } = await import("@testing-library/react");
const { SessionAttention } = await import("./SessionsModule");

afterEach(cleanup);

const row = { id: "a", title: "synthetic", project: null, inUse: false, status: "idle" } as SessionRow;
const item = (id: string, kind: string) => ({ attention_id: id, project_id: null, session_id: "a", kind, requires_action: kind === "decision" || kind === "deferred",
  status: "open", title: `synthetic ${kind}`, created_ns: 1_800_000_000_000_000_000, updated_ns: 1 });
const lists: Record<string, unknown[]> = { action: [item("d1", "decision"), item("d2", "deferred")], fyi: [item("n1", "answer"), item("n2", "decided")] };
const mount = (answer: (list: string) => unknown, advertised = true, chat?: Chat) => {
  const client = { features: ["state_read_v1"], request: async (_method: string, params: { list: string }) => answer(params.list) } as unknown as ZetaClient;
  return render(createElement(SessionAttention, { row, reader: createSessionsReader(client, () => advertised), chat }));
};
const chat = { session_id: "a", purpose: "chat", page_id: "page", page_route: "/fixture", page_title: "fixture", title: "synthetic", last_state: "idle", created_at: "2026-01-01", updated_at: "2026-01-01" } as const;
// waits for the items in any grouping, so a test reaches its own assertion
const listed = () => screen.findAllByRole("listitem");
const titles = (region: HTMLElement) => [...region.querySelectorAll(".sessions-attention-title")].map((node) => node.textContent);

test("items wait on you or are for your information, by zeta's kind; the /decisions dead end is gone", async () => {
  mount((list) => ({ items: lists[list], next_cursor: null, as_of_ns: 1 }));
  const waiting = await screen.findByRole("region", { name: "Waiting on you · 2" });
  expect(titles(waiting)).toEqual(["synthetic decision", "synthetic deferred"]);
  expect(titles(screen.getByRole("region", { name: "For your information · 2" }))).toEqual(["synthetic answer", "synthetic decided"]);
  expect(document.body.textContent).not.toContain("reply to or dismiss these in zeta with /decisions.");
});

test("each item opens the achilles chat that holds the session", async () => {
  mount((list) => ({ items: lists[list], next_cursor: null, as_of_ns: 1 }), true, chat);
  await listed();
  const links = screen.queryAllByRole("link", { name: "Continue in chat" });
  expect(links.map((link) => [link.closest("li")?.querySelector(".sessions-attention-title")?.textContent, link.getAttribute("href")])).toEqual([
    ["synthetic decision", "/fixture?chat=a"], ["synthetic deferred", "/fixture?chat=a"], ["synthetic answer", "/fixture?chat=a"], ["synthetic decided", "/fixture?chat=a"]]);
  expect(screen.queryByText(/\/decisions/)).toBeNull();
});

test("without an achilles chat, one line says where to answer", async () => {
  mount((list) => ({ items: lists[list], next_cursor: null, as_of_ns: 1 }));
  await listed();
  expect(screen.queryByRole("link", { name: "Continue in chat" })).toBeNull();
  expect(screen.queryAllByText("Answer in the Zeta terminal with /decisions.").length).toBe(1);
});

test("a kind word zeta repeats at the start of a title shows once, through the kind tag", async () => {
  const titled = (id: string, kind: string, title: string) => ({ ...item(id, kind), title });
  mount((list) => ({ items: list === "action" ? [titled("d1", "decision", "Decision: decision: pick a store"), titled("d2", "decision", "Decision: pick a store"),
    titled("d3", "deferred", "Deferred: decision: keep both")] : [], next_cursor: null, as_of_ns: 1 }));
  await listed();
  // exact match only: one prefix is the user's own words, and a different kind word is not a repeat
  expect(titles(document.body)).toEqual(["pick a store", "Decision: pick a store", "Deferred: decision: keep both"]);
});

test.each([
  ["empty", () => ({ items: [], next_cursor: null, as_of_ns: 1 }), true, "Nothing is waiting on you."],
  ["error", () => Promise.reject({ code: -32005 }), true, "zeta could not read this data right now"],
  ["older zeta", () => null, false, "The attention list needs a newer Zeta."],
] as const)("%s", async (_name, answer, advertised, text) => {
  mount(answer, advertised);
  await screen.findByText(text);
});
