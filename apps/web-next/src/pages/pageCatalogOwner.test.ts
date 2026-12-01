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
