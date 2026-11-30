import "../test-dom";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createElement } from "react";
import { ZetaError, type ZetaClient } from "@fulcrum/zeta";

// after test-dom: React must see the registered DOM.
const { act, cleanup, fireEvent, render, waitFor, within } = await import("@testing-library/react");
import type { MemoryActions } from "./MemoryActions";
const { ProjectsModule } = await import("./ProjectsModule");

afterEach(cleanup);
// achilles' own README route: `readme` answers each request, `readmeAsked` records the requested URLs
let readme: (url: string) => Response | Promise<Response> = () => Response.json({ readme: null });
const readmeAsked: string[] = [];
const realFetch = globalThis.fetch;
beforeEach(() => {
  readme = () => Response.json({ readme: null });
  readmeAsked.length = 0;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (!url.startsWith("/api/project-readme?")) return realFetch(input);
    readmeAsked.push(url);
    return readme(url);
  }) as typeof fetch;
});
afterEach(() => { globalThis.fetch = realFetch; });

// Synthetic home: the selected project is on page 2 of the project list, so its name needs a lookup.
const project = (id: string, name: string) => ({ project_id: id, name, path: `/fixture/${name}`, session_count: 0, memory_count: 1, inbox: { new: 0, claimed: 0, done: 0 } });
const memory = (id: string, kind: string) => ({ memory_id: id, kind, automatic: false, summary: `synthetic ${id}` });
const page = (items: unknown[], next_cursor: string | null = null) => ({ items, next_cursor, as_of_ns: 1 });
const answers: Record<string, (params: { cursor?: string | null }) => unknown> = {
  state_projects: ({ cursor }) => cursor ? page([project("p_target", "target")]) : page(Array.from({ length: 50 }, (_, n) => project(`p_${n}`, `bulk-${n}`)), "p2"),
  state_memory: ({ cursor }) => cursor ? page([memory("m_more", "decision")]) : page([memory("m_brief", "brief"), ...Array.from({ length: 49 }, (_, n) => memory(`m_${n}`, "decision"))], "m2"),
  state_sessions: () => page([]),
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

/** The raw text toggle at the foot of one section. */
const rawText = (view: ReturnType<typeof render>, kind: string) =>
  view.container.querySelector<HTMLElement>(`[aria-labelledby="projects-head-${kind}"] .projects-raw > summary`)!;
const rawTextOf = async (view: ReturnType<typeof render>, kind: string) => { await waitFor(() => expect(rawText(view, kind)).toBeTruthy()); return rawText(view, kind); };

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
    const reveal = await rawTextOf(view, "decision");
    expect(reveal.textContent).toBe("Take control and show raw text");
    expect(view.getByRole("heading", { level: 1 }).textContent).toBe("…");
    zeta.held.delete("state_projects");
    await act(async () => { fireEvent.click(reveal); });
    await waitFor(() => expect(view.getByRole("heading", { level: 1 }).textContent).toBe("target"));
    expect(view.getByText("/fixture/target")).toBeTruthy();
  }],
  ["lookup fails on a live socket -> nothing stored, the name resolves on the next client", async (zeta: ReturnType<typeof fakeZeta>) => {
    zeta.busy.add("state_projects p2");
    const { view } = mount(zeta, "/projects/p_target/memory");
    const reveal = await rawTextOf(view, "decision");
    await waitFor(() => expect(zeta.asked("state_projects")).toBe(3)); // list page 1, lookup page 1, lookup page 2 (busy)
    expect(view.getByRole("heading", { level: 1 }).textContent).toBe("…");
    await act(async () => { fireEvent.click(reveal); });
    await waitFor(() => expect(view.getByRole("heading", { level: 1 }).textContent).toBe("target"));
  }],
  ["next memory page interrupted by take control -> it loads on the controller", async (zeta: ReturnType<typeof fakeZeta>) => {
    zeta.held.add("state_memory m2");
    const { view } = mount(zeta, "/projects/p_target/memory");
    fireEvent.click(await view.findByRole("button", { name: "Show all 49" }));
    await waitFor(() => expect(zeta.asked("state_memory")).toBe(2)); // the second page is read without a click
    zeta.held.delete("state_memory m2");
    await act(async () => { fireEvent.click(rawText(view, "decision")); });
    await waitFor(() => expect(view.getByText("synthetic m_more")).toBeTruthy());
    expect(view.queryByText(/could not load more/i)).toBeNull();
  }],
  ["overlapping reveals -> one take at a time, then plain labels as controller", async (zeta: ReturnType<typeof fakeZeta>) => {
    zeta.held.add("project_show");
    const { view } = mount(zeta, "/projects/p_target/memory");
    const first = await rawTextOf(view, "brief");
    const other = await rawTextOf(view, "decision");
    await act(async () => { fireEvent.click(first); });
    await act(async () => { fireEvent.click(other); });
    // the hazard: a second read while the first take control is still in flight.
    expect(zeta.asked("project_show")).toBe(1);
    expect(other.textContent).toBe("Reading…");
    expect(other.getAttribute("aria-disabled")).toBe("true");
    expect(view.getByText(/Zeta lets only a controlling tab read full text/)).toBeTruthy();
    await act(async () => zeta.release());
    await waitFor(() => expect(rawText(view, "decision").textContent).toBe("Show raw text"));
    expect(rawText(view, "brief").textContent).toBe("Hide raw text");
    expect(view.getByRole("region", { name: "raw text: About" }).textContent).toContain("brief text body");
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
  await view.findByText("No notes yet. Zeta adds notes as you chat in this project.");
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
  await waitFor(() => expect(view.getByRole("heading", { level: 1 }).textContent).toBe("target"));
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
  expect((row.textContent ?? "").replace(date, "").length).toBeLessThanOrEqual(160);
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

test("a failed memory page stops the paging loop and offers load more with the error", async () => {
  const cursors: (string | null)[] = [];
  const { view } = writablePage({
    state_memory: ({ cursor = null }) => {
      cursors.push(cursor);
      return cursor === null ? page([memory("m_1", "decision")], "c1") : Promise.reject(new Error("synthetic failure"));
    },
  });
  expect((await view.findByRole("alert")).textContent).toContain("Could not load more");
  await act(() => new Promise((resolve) => setTimeout(resolve, 100)));
  expect(cursors).toEqual([null, "c1"]);
  expect(view.getByRole("button", { name: "Load more" })).toBeTruthy();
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

// a writable controller page with the given memory and recent chats; `asked` records each request with its params.
function aboutPage(rows: unknown[], { chats = () => page([]) as unknown, writable = true, path = "/projects/p_target" } = {}) {
  const asked: { method: string; params: unknown }[] = [];
  const responses: typeof answers = { ...answers, state_projects: () => page([project("p_target", "target")]), state_memory: () => page(rows), state_sessions: chats,
    state_inbox: () => page([]) };
  const zeta = fakeZeta(Object.fromEntries(Object.entries(responses).map(([method, answer]) => [method, (params: { cursor?: string | null }) => {
    asked.push({ method, params });
    return answer(params);
  }])));
  history.replaceState(null, "", path);
  // a writable tab is an observer here: the fake client negotiates no write method for a controller
  const control = { observer: writable, dropped: new Set<string>(), withControl: async () => ({ refused: "not used" }) };
  const started: { action: string; ids: string[] }[] = [];
  const actions: MemoryActions = { refresh: 0, working: false, feedback: null, dialog: null, dismiss: () => {},
    start: async (_button, _project, _name, action, rows) => { started.push({ action, ids: rows.map(({ id }) => id) }); } };
  const view = render(createElement(ProjectsModule, { client: zeta.connect() as unknown as ZetaClient, control, actions: writable ? actions : undefined }));
  return { view, asked, started };
}
const suggestion = (id: string, day: number) => ({ ...dated(id, "brief", day), automatic: true, accepted: false });
// "About", or "About 6" while its suggestions are listed
const aboutOf = async (view: ReturnType<typeof render>) => view.findByRole("region", { name: /^About/ });

test("about offers one review control for its suggestions instead of one accept button each", async () => {
  const { view, started } = aboutPage(Array.from({ length: 6 }, (_, n) => suggestion(`m_s${n}`, n)));
  const about = within(await aboutOf(view));
  await waitFor(() => expect(about.getAllByRole("button", { name: /^Review 6 suggestions$/ })).toHaveLength(1));
  expect(about.queryAllByRole("button", { name: /Review and accept/ })).toHaveLength(0);
  fireEvent.click(about.getByRole("button", { name: "Review 6 suggestions" }));
  const list = within(await aboutOf(view));
  fireEvent.click(list.getByRole("button", { name: "Show all 6" }));
  const rows = list.getAllByRole("button", { name: /^synthetic m_s/ });
  expect(rows).toHaveLength(6);
  fireEvent.click(rows[0]!);
  const detail = within(view.container.querySelector<HTMLElement>("[data-entry-detail]")!);
  fireEvent.click(detail.getByRole("button", { name: "Review and accept" }));
  expect(started).toEqual([{ action: "accept", ids: ["m_s5"] }]);
  expect(list.getAllByRole("button", { name: "Review and accept" })).toHaveLength(1);
  // "Done" at the top of the list and at its foot
  const dones = list.getAllByRole("button", { name: "Done" });
  expect(dones).toHaveLength(2);
  fireEvent.click(dones[0]!);
  expect(within(await aboutOf(view)).getByRole("button", { name: "Review 6 suggestions" })).toBeTruthy();
});

test("about text is the reviewed entries; suggestions are counted, not mixed in", async () => {
  const rows = [{ ...dated("m_ok", "brief", 0), automatic: true, accepted: true }, suggestion("m_s1", 1), suggestion("m_s2", 2), suggestion("m_s3", 3)];
  const { view } = aboutPage(rows);
  const about = await aboutOf(view);
  await waitFor(() => expect(about.querySelector(".projects-about")?.textContent).toContain("synthetic m_ok"));
  expect(about.querySelector(".projects-about")?.textContent).not.toContain("synthetic m_s");
  expect(within(about).getByRole("button", { name: "Review 3 suggestions" })).toBeTruthy();
});

test("with no reviewed entry, about shows the newest suggestion, tagged, and a read-only tab only counts the rest", async () => {
  const { view } = aboutPage([suggestion("m_s1", 1), suggestion("m_s2", 2)], { writable: false });
  const about = await aboutOf(view);
  await waitFor(() => expect(about.querySelector(".projects-about")?.textContent).toContain("synthetic m_s2"));
  expect(about.querySelector(".projects-about")?.textContent).not.toContain("synthetic m_s1");
  expect(within(about).getByText("Suggested by zeta")).toBeTruthy();
  expect(about.textContent).toContain("2 suggestions from zeta are not reviewed yet");
  expect(within(about).queryAllByRole("button", { name: /Review/ })).toHaveLength(0);
});

test("an empty project still says what it is: name, folder and its newest chats", async () => {
  const chats = () => page([{ session_id: "s_one", project_id: "p_target", title: "fixture chat", updated_ns: JAN_15 }, { session_id: "s_two", project_id: "p_target", title: null, updated_ns: JAN_15 - DAY }]);
  const { view, asked } = aboutPage([], { chats });
  const about = within(await aboutOf(view));
  await waitFor(() => expect(about.getAllByRole("link", { name: /chat/ }).length).toBeGreaterThanOrEqual(2));
  expect(asked.find(({ method }) => method === "state_sessions")?.params).toEqual({ project_id: "p_target", limit: 3 });
  expect(about.getByText("target")).toBeTruthy();
  expect(about.getByText("Automatic summary")).toBeTruthy();
  expect(view.container.querySelector(".projects-folder > summary")?.textContent).toBe("Folder: fixture/target");
  const day = (ns: number) => new Date(ns / 1e6).toLocaleDateString(undefined, { month: "short", day: "numeric" });
  expect(about.getByRole("link", { name: "fixture chat" }).getAttribute("href")).toContain("/sessions/s_one");
  expect(about.getByRole("link", { name: `Untitled chat · ${day(JAN_15 - DAY)}` }).getAttribute("href")).toContain("/sessions/s_two");
  expect(about.getByRole("link", { name: "See all chats" }).getAttribute("href")).toContain("/sessions");
  expect(about.getByText("No About yet.")).toBeTruthy();
  expect(view.getByText("No notes yet. Zeta adds notes as you chat in this project.")).toBeTruthy();
});

test("a failed chat read leaves the summary in place with one quiet line", async () => {
  const { view } = aboutPage([], { chats: () => Promise.reject(new Error("synthetic failure")) });
  const about = await aboutOf(view);
  await waitFor(() => expect(about.textContent).toContain("Could not read recent chats."));
  expect(within(about).getByText("target")).toBeTruthy();
  expect(about.textContent).toContain("fixture/target");
  expect(view.queryAllByRole("alert")).toHaveLength(0);
});

test("an empty project shows its folder README's first paragraph, tagged, from one read", async () => {
  readme = () => Response.json({ readme: "A synthetic tool for notes." });
  const { view } = aboutPage([]);
  const about = within(await aboutOf(view));
  expect((await about.findByText("A synthetic tool for notes.")).closest("figure")?.textContent).toContain("From the folder's README");
  expect(readmeAsked).toEqual([`/api/project-readme?path=${encodeURIComponent("/fixture/target")}`]);
  // the chats read and the README answer each re-render About; the README stays one read
  await act(async () => {});
  expect(readmeAsked).toHaveLength(1);
});

test("with no README line, about shows nothing for it", async () => {
  for (const answer of [() => Response.json({ readme: null }), () => new Response("refused", { status: 403 }), () => Promise.reject(new Error("synthetic"))]) {
    readme = answer;
    readmeAsked.length = 0;
    const { view } = aboutPage([]);
    const about = await aboutOf(view);
    await waitFor(() => expect(readmeAsked).toHaveLength(1));
    await act(async () => {});
    expect(about.textContent).not.toContain("README");
    expect(view.queryAllByRole("alert")).toHaveLength(0);
    cleanup();
  }
});

test("a project with an About reads no README", async () => {
  const { view } = aboutPage([dated("m_brief", "brief", 0)]);
  await waitFor(async () => expect((await aboutOf(view)).textContent).toContain("synthetic m_brief"));
  expect(readmeAsked).toHaveLength(0);
});

test("an automatic About from a zeta that sends no accepted flag is a tagged suggestion, not the user's About", async () => {
  const { view } = aboutPage([{ ...dated("m_old", "brief", 0), automatic: true }]);
  const about = await aboutOf(view);
  await waitFor(() => expect(about.querySelector(".projects-about")?.textContent).toContain("synthetic m_old"));
  expect(within(about).getByText("Suggested by zeta")).toBeTruthy();
});

test("the raw kind text sits behind one closed toggle per section, and nothing reads it unasked", async () => {
  const rows = ["brief", "decision", "state", "backlog", "changelog"].map((kind, n) => dated(`m_${kind}`, kind, n));
  const { view, asked } = aboutPage(rows, { writable: false });
  await view.findByText("synthetic m_decision");
  expect(view.queryAllByRole("button", { name: /show .* text/i })).toHaveLength(0);
  fireEvent.click(view.getByRole("button", { name: /^synthetic m_decision/ }));
  fireEvent.click(view.getByRole("button", { name: /^History/ }));
  for (const kind of ["brief", "decision", "state", "backlog", "changelog"]) {
    const details = rawText(view, kind).parentElement as HTMLDetailsElement;
    expect(details.open).toBe(false);
    expect(rawText(view, kind).textContent).toBe("Show raw text");
  }
  expect(asked.filter(({ method }) => method === "project_show")).toHaveLength(0);
});

test("an inbox message shows once, with one hide control and no caption", async () => {
  const message = { message_id: "a1", project_id: "p_target", kind: "info", status: "new", sender: "p_other", summary: "Synthetic note", created_ns: JAN_15, trusted_assignment: false, has_body: true };
  const zeta = fakeZeta({ ...answers, state_projects: () => page([project("p_target", "target")]), state_inbox: () => page([message]),
    state_inbox_detail: () => ({ message, body: "line\n".repeat(40), truncated: false }) });
  history.replaceState(null, "", "/projects/p_target/inbox");
  const control = { observer: false, dropped: new Set<string>(), withControl: async () => ({ refused: "not used" }) };
  const view = render(createElement(ProjectsModule, { client: zeta.connect() as unknown as ZetaClient, control }));
  const show = await view.findByRole("button", { name: /show message/i });
  await act(async () => { fireEvent.click(show); });
  await view.findByRole("region", { name: /message/ });
  expect(view.queryByText(/never sent to a model/) === null).toBe(true);
  expect(view.getAllByRole("button", { name: /hide message/i })).toHaveLength(1);
});

test("the list and the detail page say chats, notes and messages", async () => {
  const projects = [{ ...project("p_a", "alpha"), session_count: 3, memory_count: 12, inbox: { new: 2, claimed: 0, done: 0 } },
    { ...project("p_b", "beta"), session_count: 1, memory_count: 1, inbox: { new: 0, claimed: 0, done: 1 } }];
  const text = (view: ReturnType<typeof render>) => { const copy = view.container.cloneNode(true) as HTMLElement; copy.querySelectorAll("code").forEach((code) => code.remove()); return copy.textContent ?? ""; };
  const jargon = /\b(sessions?|memory|inbox)\b/i;
  const zeta = fakeZeta({ ...answers, state_projects: () => page(projects) });
  history.replaceState(null, "", "/projects");
  const control = { observer: false, dropped: new Set<string>(), withControl: async () => ({ refused: "not used" }) };
  const listView = render(createElement(ProjectsModule, { client: zeta.connect() as unknown as ZetaClient, control }));
  await listView.findByText("alpha");
  expect(listView.container.querySelector('[data-row="p_a"]')?.parentElement?.textContent).toContain("3 chats · 12 notes · 2 new messages");
  expect(listView.container.querySelector('[data-row="p_b"]')?.parentElement?.querySelector("small")?.textContent).toBe("1 chat · 1 note");
  expect(text(listView)).not.toMatch(jargon);
  cleanup();

  const empty = fakeZeta({ ...answers, state_projects: () => page([]) });
  const emptyList = render(createElement(ProjectsModule, { client: empty.connect() as unknown as ZetaClient, control }));
  await emptyList.findByText("No projects");
  expect(text(emptyList)).not.toMatch(jargon);
  cleanup();

  const detail = aboutPage([dated("m_a", "decision", 0)]).view;
  await detail.findByText("synthetic m_a");
  expect(detail.getByRole("link", { name: "Overview" })).toBeTruthy();
  expect(detail.getByRole("link", { name: "Messages" })).toBeTruthy();
  expect(text(detail)).not.toMatch(jargon);
  cleanup();

  const none = aboutPage([]).view;
  await none.findByText("No notes yet. Zeta adds notes as you chat in this project.");
  expect(text(none)).not.toMatch(jargon);
});

test("the header is the project name; the folder is in about, its full path behind a closed toggle", async () => {
  const { view } = aboutPage([dated("m_a", "decision", 0)]);
  await waitFor(() => expect(view.getByRole("heading", { level: 1 }).textContent).toBe("target"));
  expect(view.container.querySelector("header")?.textContent).not.toContain("/fixture/target");
  const about = await aboutOf(view);
  const folder = [...about.querySelectorAll("details")].find((details) => details.textContent?.includes("/fixture/target"));
  expect(folder?.open).toBe(false);
});

test("an entry title wraps to two lines instead of one clipped line", async () => {
  const css = await Bun.file(new URL("./projects.css", import.meta.url)).text();
  const rule = css.match(/\.projects-entry-title \{([^}]*)\}/)?.[1] ?? "";
  expect(rule).not.toContain("nowrap");
  expect(rule).toContain("-webkit-line-clamp: 2");
});
