import "../test-dom";
import { afterEach, expect, test } from "bun:test";
import { createElement } from "react";
import { ZetaError, type ZetaClient } from "@fulcrum/zeta";

// after test-dom: React must see the registered DOM.
const { act, cleanup, fireEvent, render, waitFor, within } = await import("@testing-library/react");
import type { MemoryActions } from "./MemoryActions";
const { ProjectsModule } = await import("./ProjectsModule");

afterEach(cleanup);

// Synthetic home: the selected project is on page 2 of the project list, so its name needs a lookup.
const project = (id: string, name: string) => ({ project_id: id, name, path: `/fixture/${name}`, session_count: 0, memory_count: 1, inbox: { new: 0, claimed: 0, done: 0 } });
const memory = (id: string, kind: string) => ({ memory_id: id, kind, automatic: false, summary: `synthetic ${id}` });
const page = (items: unknown[], next_cursor: string | null = null) => ({ items, next_cursor, as_of_ns: 1 });
const answers: Record<string, (params: { cursor?: string | null }) => unknown> = {
  state_projects: ({ cursor }) => cursor ? page([project("p_target", "target")]) : page(Array.from({ length: 50 }, (_, n) => project(`p_${n}`, `bulk-${n}`)), "p2"),
  state_memory: ({ cursor }) => cursor ? page([memory("m_more", "decision")]) : page([memory("m_brief", "brief"), ...Array.from({ length: 49 }, (_, n) => memory(`m_${n}`, "decision"))], "m2"),
  project_show: () => ({ memory: { digest: "d", kinds: ["brief", "decisions"].map((key) => ({ key, rendered: `${key} text body`, rendered_truncated: false })) } }),
};

/** One zeta: `held` methods (or "method cursor" requests) never answer until the socket that asked closes; `release()` answers a held show.
 * `busy` requests ("method cursor") fail once with -32005 on a live socket. `asked` counts requests over every socket. */
function fakeZeta(responses = answers) {
  const held = new Set<string>();
  const busy = new Set<string>();
  const asked: string[] = [];
  const shows: (() => void)[] = [];
  const connect = () => {
    const rejects = new Set<(error: unknown) => void>();
    const client = {
      features: ["state_read_v1", "project_writes_v1"],
      closed: false,
      request: (method: string, params: { cursor?: string | null }) => new Promise((resolve, reject) => {
        if (client.closed) return reject(new ZetaError("closed", 1006));
        asked.push(method);
        if (busy.delete(`${method} ${params.cursor ?? null}`)) return reject(Object.assign(new Error("busy"), { code: -32005 }));
        rejects.add(reject);
        const answer = () => { rejects.delete(reject); resolve(responses[method]!(params)); };
        if (method === "project_show" && held.has(method)) shows.push(answer);
        else if (!held.has(method) && !held.has(`${method} ${params.cursor ?? null}`)) answer();
      }),
      close() { client.closed = true; rejects.forEach((reject) => reject(new ZetaError("closed", 1006))); rejects.clear(); },
    };
    return client;
  };
  return { held, busy, asked: (method: string) => asked.filter((name) => name === method).length, connect, release: () => shows.splice(0).forEach((answer) => answer()) };
}

/** The page as SurfaceRouter wires it on an observer tab: taking control swaps in a controller client, closes the observer, and keeps it. */
function mount(zeta: ReturnType<typeof fakeZeta>, path: string) {
  history.replaceState(null, "", path);
  let client = zeta.connect();
  let observer = true;
  const element = () => createElement(ProjectsModule, { client: client as unknown as ZetaClient, control: { observer, dropped: new Set(), withControl } });
  const view = render(element());
  const swap = (next: typeof client, role: boolean) => { const old = client; client = next; observer = role; act(() => view.rerender(element())); old.close(); };
  async function withControl<T>(read: (reader: ZetaClient) => Promise<T>) {
    if (observer) swap(zeta.connect(), false);
    return { value: await read(client as unknown as ZetaClient) };
  }
  return { view };
}

test.each([
  ["lookup interrupted by take control -> the name resolves on the controller", async (zeta: ReturnType<typeof fakeZeta>) => {
    zeta.held.add("state_projects");
    const { view } = mount(zeta, "/projects/p_target/memory");
    const reveal = await view.findByRole("button", { name: "take control and show decision text" });
    expect(view.getByRole("heading", { level: 1 }).textContent).toBe("Projects / …");
    zeta.held.delete("state_projects");
    await act(async () => { fireEvent.click(reveal); });
    await waitFor(() => expect(view.getByRole("heading", { level: 1 }).textContent).toBe("Projects / target"));
    expect(view.getByText("/fixture/target")).toBeTruthy();
  }],
  ["lookup fails on a live socket -> nothing stored, the name resolves on the next client", async (zeta: ReturnType<typeof fakeZeta>) => {
    zeta.busy.add("state_projects p2");
    const { view } = mount(zeta, "/projects/p_target/memory");
    const reveal = await view.findByRole("button", { name: "take control and show decision text" });
    await waitFor(() => expect(zeta.asked("state_projects")).toBe(3)); // list page 1, lookup page 1, lookup page 2 (busy)
    expect(view.getByRole("heading", { level: 1 }).textContent).toBe("Projects / …");
    await act(async () => { fireEvent.click(reveal); });
    await waitFor(() => expect(view.getByRole("heading", { level: 1 }).textContent).toBe("Projects / target"));
  }],
  ["next memory page interrupted by take control -> it loads on the controller", async (zeta: ReturnType<typeof fakeZeta>) => {
    zeta.held.add("state_memory m2");
    const { view } = mount(zeta, "/projects/p_target/memory");
    fireEvent.click(await view.findByRole("button", { name: "Show all 49" }));
    await waitFor(() => expect(zeta.asked("state_memory")).toBe(2)); // the second page is read without a click
    zeta.held.delete("state_memory m2");
    await act(async () => { fireEvent.click(view.getByRole("button", { name: "take control and show decision text" })); });
    await waitFor(() => expect(view.getByText("synthetic m_more")).toBeTruthy());
    expect(view.queryByText(/could not load more/)).toBeNull();
  }],
  ["overlapping reveals -> one take at a time, then plain labels as controller", async (zeta: ReturnType<typeof fakeZeta>) => {
    zeta.held.add("project_show");
    const { view } = mount(zeta, "/projects/p_target/memory");
    const first = await view.findByRole("button", { name: "take control and show brief text" });
    const other = view.getByRole("button", { name: "take control and show decision text" });
    await act(async () => { fireEvent.click(first); });
    await act(async () => { fireEvent.click(other); });
    // the hazard: a second read while the first take control is still in flight.
    expect(zeta.asked("project_show")).toBe(1);
    expect(other.textContent).toBe("reading…");
    expect(other.getAttribute("aria-disabled")).toBe("true");
    expect(view.getByText(/Zeta lets only a controlling tab read full text/)).toBeTruthy();
    await act(async () => zeta.release());
    expect(await view.findByRole("button", { name: "show decision text" })).toBeTruthy();
    expect(view.getByRole("region", { name: "brief text" }).textContent).toContain("brief text body");
  }],
] as const)("%s", async (_name, run) => { await run(fakeZeta()); });

test("an open memory entry follows refresh and closes when removed", async () => {
  const row = { ...memory("m_review", "decision"), automatic: true, accepted: false };
  let rows = [row];
  const zeta = fakeZeta({ ...answers, state_memory: () => page(rows) });
  const client = zeta.connect() as unknown as ZetaClient;
  history.replaceState(null, "", "/projects/p_target/memory");
  const control = { observer: true, dropped: new Set<string>(), withControl: async () => ({ refused: "not used" }) };
  const actions: MemoryActions = { refresh: 0, working: false, feedback: null, dialog: null, start: async () => {}, dismiss: () => {} };
  const element = (refresh: number) => createElement(ProjectsModule, { client, control, actions: { ...actions, refresh } });
  const view = render(element(0));
  fireEvent.click(await view.findByRole("button", { name: row.summary }));
  const detail = () => view.container.querySelector<HTMLElement>("[data-entry-detail]");
  const panel = () => within(detail()!);
  expect(panel().getByRole("button", { name: "Review and accept" })).toBeTruthy();
  expect(panel().getByText(row.summary)).toBeTruthy();

  const accepted = { ...row, accepted: true, summary: "refreshed summary" };
  rows = [accepted];
  view.rerender(element(1));
  await view.findByRole("button", { name: accepted.summary });
  expect(!!panel().queryByRole("button", { name: "Review and accept" })).toBe(false);
  expect(!!panel().queryByText(row.summary)).toBe(false);
  expect(panel().getByText(accepted.summary)).toBeTruthy();
  expect(panel().getByText("Accepted")).toBeTruthy();

  rows = [];
  view.rerender(element(2));
  await view.findByText("no memory");
  expect(detail()).toBeNull();

  rows = [accepted];
  view.rerender(element(3));
  await view.findByRole("button", { name: accepted.summary });
  expect(detail()).toBeNull();
});

// a project page with only the given memory rows, read as a controller tab.
function memoryPage(rows: unknown[], counts = {}) {
  const zeta = fakeZeta({ ...answers,
    state_projects: () => page([{ ...project("p_target", "target"), ...counts }]),
    state_memory: () => page(rows) });
  history.replaceState(null, "", "/projects/p_target");
  const control = { observer: false, dropped: new Set<string>(), withControl: async () => ({ refused: "not used" }) };
  return render(createElement(ProjectsModule, { client: zeta.connect() as unknown as ZetaClient, control }));
}
// a date in this year, so the row shows it without the year
const JAN_15 = Date.UTC(new Date().getFullYear(), 0, 15, 12) * 1e6;
const DAY = 86_400_000 * 1e6;
const dated = (id: string, kind: string, day: number, summary = `synthetic ${id}`) => ({ ...memory(id, kind), summary, created_ns: JAN_15 + day * DAY });
// text order in the page, so the base layout reaches the same assertions.
const shown = (view: ReturnType<typeof render>, ids: string[]) => ids.filter((id) => view.container.textContent?.includes(`synthetic ${id}`))
  .sort((a, b) => view.container.textContent!.indexOf(`synthetic ${a}`) - view.container.textContent!.indexOf(`synthetic ${b}`));

test("the overview says how many chats, notes and new messages the project has", async () => {
  const view = memoryPage([dated("m_a", "decision", 0)], { session_count: 3, memory_count: 1, inbox: { new: 2, claimed: 0, done: 0 } });
  await view.findByText("synthetic m_a");
  await waitFor(() => expect(view.getByRole("heading", { level: 1 }).textContent).toBe("Projects / target"));
  expect(view.container.textContent).toContain("3 chats · 1 note · 2 new messages");
});

test("a section lists its entries newest first, whatever the reply order", async () => {
  const view = memoryPage([dated("m_old", "decision", -2), dated("m_new", "decision", 1), dated("m_mid", "decision", 0)]);
  await view.findByText("synthetic m_old");
  expect(shown(view, ["m_old", "m_new", "m_mid"])).toEqual(["m_new", "m_mid", "m_old"]);
});

test("an entry shows a short title and its date; the full text appears only once it is opened", async () => {
  const long = `Keep every project note as one short entry so the page stays readable ${"and the rest of the entry explains the reason in detail ".repeat(6)}`.trim();
  expect(long.length).toBeGreaterThan(400);
  const view = memoryPage([dated("m_long", "decision", 0, long)]);
  const row = await view.findByRole("button", { name: /^Keep every project note/ });
  expect(view.container.textContent).not.toContain(long);
  const date = new Date(JAN_15 / 1e6).toLocaleDateString(undefined, { month: "short", day: "numeric" });
  expect(row.querySelector("time")?.textContent).toBe(date);
  expect((row.textContent ?? "").replace(date, "").length).toBeLessThanOrEqual(90);
  expect(row.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(row);
  expect(row.getAttribute("aria-expanded")).toBe("true");
  expect(view.container.textContent).toContain(long);
  fireEvent.click(row);
  expect(view.container.textContent).not.toContain(long);
});

test("a long section shows five entries and a show all button", async () => {
  const ids = Array.from({ length: 20 }, (_, n) => `m_${String(n).padStart(2, "0")}`);
  const view = memoryPage(ids.map((id, n) => dated(id, "decision", n)));
  await view.findByText("synthetic m_19");
  expect(shown(view, ids)).toEqual(["m_19", "m_18", "m_17", "m_16", "m_15"]);
  fireEvent.click(view.getByRole("button", { name: "Show all 20" }));
  expect(shown(view, ids)).toHaveLength(20);
});

test("history starts closed and opens from its heading", async () => {
  const view = memoryPage([dated("m_d", "decision", 0), dated("m_c", "changelog", 0)]);
  await view.findByText("synthetic m_d");
  expect(view.queryByText("synthetic m_c")).toBeNull();
  const heading = view.getByRole("button", { name: /^History/ });
  expect(heading.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(heading);
  expect(heading.getAttribute("aria-expanded")).toBe("true");
  expect(view.getByText("synthetic m_c")).toBeTruthy();
});

test("every memory page is read without a click, so a section's count is the whole kind", async () => {
  const zeta = fakeZeta();
  mount(zeta, "/projects/p_target/memory");
  await waitFor(() => expect(zeta.asked("state_memory")).toBe(2));
});

// an observer page that can write memory: `start` records each write it is asked to begin.
function writablePage(responses: typeof answers) {
  const zeta = fakeZeta({ ...answers, ...responses });
  const client = zeta.connect() as unknown as ZetaClient;
  history.replaceState(null, "", "/projects/p_target/memory");
  const control = { observer: true, dropped: new Set<string>(), withControl: async () => ({ refused: "not used" }) };
  const started: { action: string; ids: string[] }[] = [];
  const actions: MemoryActions = { refresh: 0, working: false, feedback: null, dialog: null, dismiss: () => {},
    start: async (_button, _project, _name, action, rows) => { started.push({ action, ids: rows.map(({ id }) => id) }); } };
  const element = (refresh: number) => createElement(ProjectsModule, { client, control, actions: { ...actions, refresh } });
  return { zeta, started, element, view: render(element(0)) };
}

test("a refresh that lands with a finished page reads every page of the new request", async () => {
  let generation = 0;
  const cursors: (string | null)[] = [];
  let finishFirst!: () => void;
  const held = new Promise<void>((resolve) => { finishFirst = resolve; });
  const { view, element } = writablePage({
    state_memory: ({ cursor = null }) => {
      cursors.push(cursor);
      if (cursor === null) return page([memory("m_1", "decision")], generation ? "c2" : "c1");
      // the old request's page 2 points at a page 3 that the new request does not have
      if (cursor === "c1") return held.then(() => page([memory("m_old", "decision")], "c1b"));
      if (cursor === "c1b") return page([memory("m_old_3", "decision")]);
      return page([memory("m_2", "decision")]);
    },
  });
  await waitFor(() => expect(cursors).toEqual([null, "c1"]));
  // the old page answers and the refresh arrives in one react commit
  await act(async () => {
    generation = 1;
    finishFirst();
    await new Promise((resolve) => setTimeout(resolve, 0));
    view.rerender(element(1));
  });
  await waitFor(() => expect(view.queryByText("synthetic m_2")).toBeTruthy());
  expect(cursors.slice(2)).toEqual([null, "c2"]);
  expect(view.queryByText("synthetic m_old")).toBeNull();
  expect(view.queryByText("synthetic m_old_3")).toBeNull();
});

test("escape on the row button closes the open entry and keeps focus on the row", async () => {
  const { view } = writablePage({ state_memory: () => page([memory("m_a", "decision")]) });
  const row = await view.findByRole("button", { name: "synthetic m_a" });
  row.focus();
  fireEvent.click(row);
  expect(row.getAttribute("aria-expanded")).toBe("true");
  fireEvent.keyDown(row, { key: "Escape" });
  expect(row.getAttribute("aria-expanded")).toBe("false");
  expect(view.container.querySelector("[data-entry-detail]")).toBeNull();
  expect(document.activeElement).toBe(row);
});

test("each automatic brief line keeps its tag, chat link and full entry, and its accept button names it", async () => {
  const brief = (id: string, session: string) => ({ ...memory(id, "brief"), automatic: true, accepted: false, source_session_id: session });
  const { view, started } = writablePage({ state_memory: () => page([brief("m_b1", "s_one"), brief("m_b2", "s_two")]) });
  const scope = within(await view.findByRole("region", { name: "About" }));
  expect(scope.getAllByText("Automatic")).toHaveLength(2);
  expect(scope.getAllByRole("link", { name: "Open the chat it came from" }).map((link) => link.getAttribute("href"))).toEqual([
    expect.stringContaining("/sessions/s_one"), expect.stringContaining("/sessions/s_two")]);
  expect(scope.getByRole("button", { name: "take control and show full entry: synthetic m_b2" })).toBeTruthy();
  fireEvent.click(scope.getByRole("button", { name: "Review and accept: synthetic m_b2" }));
  expect(started).toEqual([{ action: "accept", ids: ["m_b2"] }]);
});

test("about shows actions only for briefs that can be accepted, and no full entry for a plain brief", async () => {
  // 85 briefs, 51 of them automatic and not yet accepted
  const rows = Array.from({ length: 85 }, (_, n) => ({ ...memory(`m_b${n}`, "brief"), automatic: n < 51, accepted: false, has_body: false }));
  const { view } = writablePage({ state_memory: () => page(rows) });
  const about = await view.findByRole("region", { name: "About" });
  // accessible names without a role query: 85 rows make role queries slow
  const names = [...about.querySelectorAll("button")].map((button) => button.getAttribute("aria-label") ?? button.textContent ?? "");
  expect(names.filter((name) => name.startsWith("Review and accept")).length).toBeLessThanOrEqual(51);
  expect(names.filter((name) => name.endsWith("show full entry: synthetic m_b60"))).toEqual([]);
  expect(names.filter((name) => name.includes("show full entry")).length).toBeLessThanOrEqual(51);
});

test("a failed memory page stops the paging loop and offers load more with the error", async () => {
  const cursors: (string | null)[] = [];
  const { view } = writablePage({
    state_memory: ({ cursor = null }) => {
      cursors.push(cursor);
      return cursor === null ? page([memory("m_1", "decision")], "c1") : Promise.reject(new Error("synthetic failure"));
    },
  });
  expect((await view.findByRole("alert")).textContent).toContain("could not load more");
  await act(() => new Promise((resolve) => setTimeout(resolve, 100)));
  expect(cursors).toEqual([null, "c1"]);
  expect(view.getByRole("button", { name: "load more" })).toBeTruthy();
});

test("manage selects entries and starts one bulk resolve for them", async () => {
  const { view, started } = writablePage({ state_memory: () => page(["m_a", "m_b", "m_c"].map((id) => memory(id, "decision"))) });
  fireEvent.click(await view.findByRole("button", { name: "Manage" }));
  fireEvent.click(view.getByRole("checkbox", { name: "synthetic m_a" }));
  fireEvent.click(view.getByRole("checkbox", { name: "synthetic m_c" }));
  expect(view.getByText(/^2 selected/)).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "Review and resolve" }));
  expect(started).toEqual([{ action: "resolve", ids: ["m_a", "m_c"] }]);
});
