import { expect, test } from "bun:test";
import { createPageCatalogOwner, pageRows, type ApiPage } from "./pageCatalogOwner";

// synthetic pages, as the server sends them
const page = (id: string, title: string, extra: Partial<ApiPage> = {}) =>
  ({ id, route: `/${id}`, title, updated_at: "2026-12-01T10:00:00Z", archived_at: null, failing_jobs: 0, ...extra });

test("paging appends in server order, drops malformed rows, and a repeated row stays one row", async () => {
  const answers: Record<string, unknown> = {
    "": { pages: [page("home", "Home"), page("a1", "Budget"), { id: "", route: "/x", title: "x" }, { id: "b2" }, "junk"], next: "c1" },
    c1: { pages: [page("a1", "Budget"), page("c3", "Budget", { failing_jobs: 2 })], next: null },
  };
  const urls: string[] = [];
  const owner = createPageCatalogOwner({
    fetcher: async (input) => {
      const url = new URL(String(input), "http://local");
      urls.push(`${url.searchParams.get("archived")}:${url.searchParams.get("before") ?? ""}`);
      return url.searchParams.get("archived") === "1" ? Response.json({ nope: true }) : Response.json(answers[url.searchParams.get("before") ?? ""]);
    },
  });
  const settled = () => new Promise((resolve) => setTimeout(resolve, 0));
  const stop = owner.start();
  try {
    await settled();
    expect(owner.getSnapshot().archived.phase).toBe("error");
    expect(owner.getSnapshot().active).toMatchObject({ phase: "ready", next: "c1" });
    expect(owner.getSnapshot().active.pages.map((p) => p.id)).toEqual(["home", "a1"]);
    owner.more("active");
    await settled();
    const { active } = owner.getSnapshot();
    expect(active.next).toBeNull();
    expect(pageRows(active.pages).map((row) => [row.id, row.meta, row.twin])).toEqual([
      ["home", null, null], ["a1", "/a1", "/a1"], ["c3", "2 failing", "/c3"],
    ]);
    expect(urls).toEqual(["0:", "1:", "0:c1"]);
  } finally {
    stop();
  }
});

test("a page's own running or approval chat marks it; home's chats and page builds do not", () => {
  const rows = pageRows([page("home", "Home"), page("p1", "Log"), page("p2", "Plan")], [
    { page_id: "home", purpose: "chat", last_state: "running" },
    { page_id: "p1", purpose: "chat", last_state: "running" },
    { page_id: "p2", purpose: "page_build", last_state: "approval" },
  ]);
  expect(rows.map((row) => [row.meta, row.attention])).toEqual([[null, false], ["building", false], [null, false]]);
});

// a fake /api/pages over a mutable store: 150 live pages, newest first, pages of `limit` with an id cursor
function fakeServer() {
  const store = Array.from({ length: 150 }, (_, i) => page(`p${i}`, `Page ${i}`));
  const fetcher = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://local");
    if (init?.method === "PATCH") {
      const row = store.find((p) => p.id === decodeURIComponent(url.pathname.split("/").pop() ?? ""))!;
      const change = JSON.parse(String(init.body));
      if ("title" in change) row.title = change.title;
      if ("archived" in change) row.archived_at = change.archived ? "2026-12-02T00:00:00Z" : null;
      return Response.json(row);
    }
    const rows = store.filter((p) => (p.archived_at !== null) === (url.searchParams.get("archived") === "1"));
    const before = url.searchParams.get("before");
    const start = before ? rows.findIndex((p) => p.id === before) + 1 : 0;
    const limit = Number(url.searchParams.get("limit"));
    const slice = rows.slice(start, start + limit);
    return Response.json({ pages: slice, next: start + limit < rows.length ? slice.at(-1)!.id : null });
  };
  return { store, fetcher };
}

test.each([
  ["rename keeps the second batch, with the new title", (o: ReturnType<typeof createPageCatalogOwner>) => o.update("p120", { title: "Renamed" }), 150, 0],
  ["archive drops only that row from the live list", (o: ReturnType<typeof createPageCatalogOwner>) => o.update("p120", { archived: true }), 149, 1],
  ["restore puts the row back without collapsing the list", async (o: ReturnType<typeof createPageCatalogOwner>) => {
    await o.update("p120", { archived: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await o.restore("p120");
  }, 150, 0],
] as const)("%s", async (_name, mutate, activeCount, archivedCount) => {
  const { fetcher } = fakeServer();
  const owner = createPageCatalogOwner({ fetcher });
  const settled = () => new Promise((resolve) => setTimeout(resolve, 0));
  const stop = owner.start();
  try {
    await settled();
    owner.more("active");
    await settled();
    expect(owner.getSnapshot().active.pages).toHaveLength(150);
    await mutate(owner);
    await settled();
    const { active, archived } = owner.getSnapshot();
    expect(active.pages.map((p) => p.id)).toEqual(
      Array.from({ length: 150 }, (_, i) => `p${i}`).filter((id) => activeCount === 150 || id !== "p120"),
    );
    if (activeCount === 150) expect(active.pages.find((p) => p.id === "p120")?.title).toBe(_name.startsWith("rename") ? "Renamed" : "Page 120");
    expect(active.next).toBeNull();
    expect(archived.pages).toHaveLength(archivedCount);
  } finally {
    stop();
  }
});

test("a Show more pressed during a reload neither duplicates rows nor keeps a stale title", async () => {
  const { fetcher } = fakeServer();
  const owner = createPageCatalogOwner({ fetcher });
  const settled = () => new Promise((resolve) => setTimeout(resolve, 0));
  const stop = owner.start();
  try {
    await settled();
    await owner.update("p50", { title: "Renamed" });
    owner.more("active"); // the reload is still reading
    await settled();
    owner.more("active");
    await settled();
    const ids = owner.getSnapshot().active.pages.map((p) => p.id);
    expect(ids).toEqual(Array.from({ length: 150 }, (_, i) => `p${i}`));
    expect(owner.getSnapshot().active.pages[50].title).toBe("Renamed");
  } finally {
    stop();
  }
});
