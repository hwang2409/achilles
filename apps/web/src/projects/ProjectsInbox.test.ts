import "../test-dom";
import { afterEach, expect, test } from "bun:test";
import { createElement } from "react";
import type { ZetaClient } from "@fulcrum/zeta";

// after test-dom: React must see the registered DOM.
const { act, cleanup, fireEvent, render, waitFor, within } = await import("@testing-library/react");
const { ProjectsModule } = await import("./ProjectsModule");

afterEach(cleanup);

// Synthetic inbox: ten messages in zeta order (newest first); only the 8th is new.
const JAN_15 = Date.UTC(2025, 0, 15, 12) * 1e6;
const page = (items: unknown[]) => ({ items, next_cursor: null, as_of_ns: 1 });
const message = (n: number, extra: Record<string, unknown> = {}) => ({ message_id: `a${n}`, project_id: "p_target", kind: "reply", status: "done",
  sender: "p_other", summary: `Synthetic message ${n}`, created_ns: JAN_15 - n * 1e12, trusted_assignment: false, has_body: true, ...extra });
const inbox = Array.from({ length: 10 }, (_, n) => message(n + 1, n === 7 ? { status: "new", summary: "Decision: decision: ship it" } : {}));
inbox[2] = message(3, { summary: "Decision: decision tree", kind: "bug_report", trusted_assignment: true });

function mount(path: string, messages = inbox) {
  const asked: { method: string; params: Record<string, unknown> }[] = [];
  const answers: Record<string, (params: Record<string, unknown>) => unknown> = {
    state_projects: () => page([{ project_id: "p_target", name: "target", path: "/fixture/target", session_count: 2, memory_count: 0,
      inbox: { new: 1, claimed: 0, done: 9 } }, { project_id: "p_other", name: "other", path: null, session_count: 0, memory_count: 0, inbox: { new: 0, claimed: 0, done: 0 } }]),
    state_memory: () => page([]),
    state_sessions: () => page([]),
    state_inbox: ({ status }) => page(status ? messages.filter((row) => row.status === status) : messages),
    state_inbox_detail: ({ message_id }) => ({ message: messages.find((row) => row.message_id === message_id), body: `body of ${message_id}`, truncated: false }),
  };
  const client = { features: ["state_read_v1"], closed: false, close() {},
    request: async (method: string, params: Record<string, unknown>) => { asked.push({ method, params }); return answers[method]!(params); } };
  history.replaceState(null, "", path);
  const control = { observer: false, dropped: new Set<string>(), withControl: async () => ({ refused: "not used" }) };
  const view = render(createElement(ProjectsModule, { client: client as unknown as ZetaClient, control }));
  return { view, asked };
}
const titles = (list: HTMLElement) => [...list.querySelectorAll("li h3")].map((heading) => heading.textContent);

test("new messages come first under their own heading, the rest under Earlier", async () => {
  const { view, asked } = mount("/projects/p_target/inbox");
  const fresh = await view.findByRole("region", { name: "New · 1" });
  expect(titles(fresh)).toEqual(["Decision: ship it"]);
  expect(view.container.querySelector(".projects-tab li h3")?.textContent).toBe("Decision: ship it");
  expect(asked.some(({ method, params }) => method === "state_inbox" && params.status === "new")).toBe(true);
  const earlier = view.getByRole("region", { name: "Earlier" });
  expect(titles(earlier)).toHaveLength(9);
  expect(titles(earlier)).not.toContain("Decision: ship it");
});

test("a row says what it is in plain words", async () => {
  const { view } = mount("/projects/p_target/inbox");
  await view.findByRole("region", { name: "New · 1" });
  expect(view.container.textContent).not.toMatch(/titles and senders only|is not cached|information|trusted assignment/);
  const row = (id: string) => view.container.querySelector<HTMLElement>(`li[data-row="${id}"]`)!;
  expect(row("a8").querySelector("small")?.textContent).toBe("Reply · New");
  expect(row("a3").querySelector("h3")?.textContent).toBe("Decision: decision tree");
  expect(row("a3").querySelector("small")?.textContent).toStartWith("Bug report · Done");
  expect(within(row("a3")).getByText("Assigned")).toBeTruthy();
  expect(within(row("a1")).queryByText("Assigned")).toBeNull();
});

test("the row title opens the message; there is no separate show button", async () => {
  const { view } = mount("/projects/p_target/inbox");
  const fresh = await view.findByRole("region", { name: "New · 1" });
  const opener = within(fresh).getByRole("button", { name: /Decision: ship it/ });
  expect(opener.textContent).toBe("Decision: ship it");
  expect(opener.getAttribute("aria-expanded")).toBe("false");
  expect(within(fresh).getAllByRole("button")).toHaveLength(1);
  await act(async () => { fireEvent.click(opener); });
  await within(fresh).findByText("body of a8");
  expect(opener.getAttribute("aria-expanded")).toBe("true");
  expect(opener.getAttribute("aria-label")).toBe("Hide message: Decision: ship it");
  expect(within(fresh).getAllByRole("button")).toHaveLength(1);
  await act(async () => { fireEvent.click(opener); });
  expect(within(fresh).queryByText("body of a8")).toBeNull();
});

test("the new message count on the overview opens Messages with focus on the New heading", async () => {
  const { view } = mount("/projects/p_target");
  const link = await view.findByRole("link", { name: "1 new message" });
  await act(async () => { fireEvent.click(link); });
  const heading = await view.findByRole("heading", { name: "New · 1" });
  await waitFor(() => expect(document.activeElement).toBe(heading));
});

test("with no new messages there is one plain list and no group headings", async () => {
  const { view } = mount("/projects/p_target/inbox", inbox.map((row) => ({ ...row, status: "done" })));
  await view.findByText("Synthetic message 1");
  expect(view.queryByRole("heading", { name: /^New|^Earlier/ })).toBeNull();
  expect(view.container.querySelectorAll(".projects-tab li")).toHaveLength(10);
});
