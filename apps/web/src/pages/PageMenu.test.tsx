import "../test-dom";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { pageDestination } from "../layout/destinations";
import { createPageCatalogOwner, type ApiPage } from "./pageCatalogOwner";
import type { PageDetail, PageDetailOwner } from "./pageDetailOwner";
import { PageMenu } from "./PageMenu";

// happy-dom has no popover API and lays nothing out: give the menu its hide, and every element a box so focus can return
const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
const saved = { hidePopover: proto.hidePopover, getClientRects: proto.getClientRects };
const realFetch = globalThis.fetch;
beforeEach(() => {
  proto.hidePopover = function hidePopover() {};
  proto.getClientRects = function getClientRects() { return [{}]; };
});
afterEach(() => {
  cleanup();
  document.body.replaceChildren();
  Object.assign(proto, saved);
  globalThis.fetch = realFetch;
});

const detailOf = (id: string, title: string): PageDetail => ({ id, route: `/${id}`, title, zeta_session_id: null, archived_at: null, create_mode: false,
  failing_jobs: 0, approval_mode: null, workspace: null, code: { version: 2, digest: "d" }, unsupported_format: null });
const apiPage = (page: PageDetail): ApiPage => ({ id: page.id, route: page.route, title: page.title, updated_at: "", archived_at: page.archived_at, failing_jobs: 0 });

type Call = { url: string; method: string; body: unknown };
/** A fake achilles: one page table and one AGENTS.md per page, read and written like the server does (the text stands in for the etag). */
function fakeServer(pages: PageDetail[], files: Record<string, string> = {}, refuse?: { status: number; text: string }) {
  const calls: Call[] = [];
  const etag = (text: string | undefined) => text === undefined ? null : `sha:${text}`;
  const fetcher = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://local");
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url: url.pathname + url.search, method, body });
    if (url.pathname === "/api/pages") {
      const archived = url.searchParams.get("archived") === "1";
      return Response.json({ pages: pages.filter((page) => Boolean(page.archived_at) === archived).map(apiPage), next: null });
    }
    const [, , , rawId, rest] = url.pathname.split("/");
    const id = decodeURIComponent(rawId);
    if (rest === "instructions") {
      if (method === "PUT") {
        if (body.base !== etag(files[id])) return new Response("AGENTS.md changed on disk", { status: 409 });
        if (body.text.trim()) files[id] = body.text; else delete files[id];
      }
      const text = files[id];
      return Response.json({ text: text ?? "", exists: text !== undefined, updated_at: null, etag: etag(text) });
    }
    if (method === "PATCH") {
      if (refuse) return new Response(refuse.text, { status: refuse.status });
      const page = pages.find((row) => row.id === id)!;
      if (body.title) page.title = body.title;
      if (body.archived) page.archived_at = "2026-12-01T10:00:00Z";
      return Response.json({ id, route: page.route, title: page.title, archived_at: page.archived_at });
    }
    return new Response("not found", { status: 404 });
  };
  globalThis.fetch = fetcher as typeof fetch;
  return { calls, fetcher };
}

async function openMenu(page: PageDetail, server: ReturnType<typeof fakeServer>) {
  const catalog = createPageCatalogOwner({ fetcher: server.fetcher });
  const stop = catalog.start();
  let reloads = 0;
  const detail = { reload: () => { reloads++; } } as unknown as PageDetailOwner;
  const view = render(<PageMenu id="page-menu" item={pageDestination(page.id, page.title)} close={() => {}} page={page} detail={detail} catalog={catalog} />);
  await act(async () => {});
  const trigger = view.getByRole("button", { name: "More page actions" });
  const choose = async (label: string) => {
    fireEvent.click(trigger);
    await act(async () => { fireEvent.click(view.getByRole("button", { name: label })); });
  };
  return { view, trigger, catalog, choose, stop, reloads: () => reloads };
}
const textbox = (view: ReturnType<typeof render>, name: string) => view.getByRole("textbox", { name }) as HTMLTextAreaElement;
const cancel = (view: ReturnType<typeof render>) => fireEvent(view.container.ownerDocument.querySelector("dialog")!, new Event("cancel", { cancelable: true }));

// instructions, carried from the old InstructionsDialog tests

test("instructions open with the text on disk, read fresh each open, and say when they apply", async () => {
  const files = { reading: "answer in french\n" };
  const server = fakeServer([detailOf("reading", "Reading list")], files);
  const ui = await openMenu(detailOf("reading", "Reading list"), server);
  try {
    await ui.choose("Instructions");
    await waitFor(() => expect(textbox(ui.view, "Instructions").value).toBe("answer in french\n"));
    expect(ui.view.getByRole("dialog", { name: "Instructions" }).textContent).toContain("Applies to new chats and to chats when you open them again.");
    files.reading = "answer in german\n";
    cancel(ui.view);
    expect(ui.view.queryByRole("dialog")).toBeNull();
    await ui.choose("Instructions");
    await waitFor(() => expect(textbox(ui.view, "Instructions").value).toBe("answer in german\n"));
    expect(server.calls.filter((call) => call.url.endsWith("/instructions")).map((call) => call.method)).toEqual(["GET", "GET"]);
  } finally { ui.stop(); }
});

test("instructions save with PUT and the loaded etag, Cmd+Enter saves too, and the panel says saved", async () => {
  const files: Record<string, string> = {};
  const server = fakeServer([detailOf("reading", "Reading list")], files);
  const ui = await openMenu(detailOf("reading", "Reading list"), server);
  try {
    await ui.choose("Instructions");
    await waitFor(() => expect(textbox(ui.view, "Instructions").value).toBe(""));
    fireEvent.change(textbox(ui.view, "Instructions"), { target: { value: "be brief" } });
    await act(async () => { fireEvent.click(ui.view.getByRole("button", { name: "Save" })); });
    await waitFor(() => expect(ui.view.getByRole("status").textContent).toBe("Saved"));
    expect(server.calls.find((call) => call.method === "PUT")).toEqual({ url: "/api/pages/reading/instructions", method: "PUT", body: { text: "be brief", base: null } });
    expect(files.reading).toBe("be brief");
    fireEvent.change(textbox(ui.view, "Instructions"), { target: { value: "be very brief" } });
    await act(async () => { fireEvent.keyDown(textbox(ui.view, "Instructions"), { key: "Enter", metaKey: true }); });
    await waitFor(() => expect(files.reading).toBe("be very brief"));
  } finally { ui.stop(); }
});

test("empty instructions say they remove the file, and saving deletes it", async () => {
  const files: Record<string, string> = { reading: "old rules" };
  const server = fakeServer([detailOf("reading", "Reading list")], files);
  const ui = await openMenu(detailOf("reading", "Reading list"), server);
  try {
    await ui.choose("Instructions");
    await waitFor(() => expect(textbox(ui.view, "Instructions").value).toBe("old rules"));
    fireEvent.change(textbox(ui.view, "Instructions"), { target: { value: "  \n" } });
    expect(ui.view.getByRole("note").textContent).toBe("Empty text removes the instructions.");
    await act(async () => { fireEvent.click(ui.view.getByRole("button", { name: "Save" })); });
    await waitFor(() => expect(ui.view.getByRole("status").textContent).toBe("Instructions removed"));
    expect(server.calls.find((call) => call.method === "PUT")?.body).toEqual({ text: "  \n", base: "sha:old rules" });
    expect(files).toEqual({});
    expect(ui.view.queryByRole("note")).toBeNull();
  } finally { ui.stop(); }
});

test("another page's instructions read and write that page only", async () => {
  const files: Record<string, string> = { reading: "reading rules" };
  const server = fakeServer([detailOf("other page", "Other")], files);
  const ui = await openMenu(detailOf("other page", "Other"), server);
  try {
    await ui.choose("Instructions");
    await waitFor(() => expect(textbox(ui.view, "Instructions").value).toBe(""));
    fireEvent.change(textbox(ui.view, "Instructions"), { target: { value: "other rules" } });
    await act(async () => { fireEvent.click(ui.view.getByRole("button", { name: "Save" })); });
    await waitFor(() => expect(files["other page"]).toBe("other rules"));
    expect(files.reading).toBe("reading rules");
    expect(server.calls.filter((call) => call.url.includes("/instructions")).map((call) => call.url))
      .toEqual(["/api/pages/other%20page/instructions", "/api/pages/other%20page/instructions"]);
  } finally { ui.stop(); }
});

test("Esc closes instructions and focus returns to the menu button; unsaved text asks first", async () => {
  const server = fakeServer([detailOf("reading", "Reading list")], { reading: "rules" });
  const ui = await openMenu(detailOf("reading", "Reading list"), server);
  try {
    await ui.choose("Instructions");
    await waitFor(() => expect(textbox(ui.view, "Instructions").value).toBe("rules"));
    fireEvent.change(textbox(ui.view, "Instructions"), { target: { value: "rules, edited" } });
    // the panel asks in place; Keep editing is focused, and it or Esc returns to the text unchanged
    cancel(ui.view);
    ui.view.getByRole("group", { name: "Discard your changes to the instructions?" });
    expect(document.activeElement).toBe(ui.view.getByRole("button", { name: "Keep editing" }));
    cancel(ui.view);
    expect(document.querySelector(".panel-confirm")).toBeNull();
    expect(document.activeElement).toBe(textbox(ui.view, "Instructions"));
    expect(textbox(ui.view, "Instructions").value).toBe("rules, edited");
    cancel(ui.view);
    fireEvent.click(ui.view.getByRole("button", { name: "Discard" }));
    expect(ui.view.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(ui.trigger);
  } finally { ui.stop(); }
});

test("an instructions load error shows the server's reason instead of an editor", async () => {
  const server = fakeServer([detailOf("reading", "Reading list")]);
  globalThis.fetch = (async () => new Response("AGENTS.md is not a plain file", { status: 409 })) as unknown as typeof fetch;
  const ui = await openMenu(detailOf("reading", "Reading list"), server);
  try {
    await ui.choose("Instructions");
    await waitFor(() => expect(ui.view.getByRole("alert").textContent).toBe("AGENTS.md is not a plain file"));
    expect(ui.view.queryByRole("textbox", { name: "Instructions" })).toBeNull();
  } finally { ui.stop(); }
});

test("saving over instructions the agent changed meanwhile is refused, and Reload reads the disk again", async () => {
  const files: Record<string, string> = { reading: "old rules" };
  const server = fakeServer([detailOf("reading", "Reading list")], files);
  const ui = await openMenu(detailOf("reading", "Reading list"), server);
  const writes = () => server.calls.filter((call) => call.url.endsWith("/instructions"));
  try {
    await ui.choose("Instructions");
    await waitFor(() => expect(textbox(ui.view, "Instructions").value).toBe("old rules"));
    files.reading = "the agent's rules";
    fireEvent.change(textbox(ui.view, "Instructions"), { target: { value: "my rules" } });
    await act(async () => { fireEvent.click(ui.view.getByRole("button", { name: "Save" })); });
    await waitFor(() => expect(ui.view.getByRole("alert").textContent).toBe("The instructions changed on disk. Reload to see them."));
    expect(writes()[1].body).toEqual({ text: "my rules", base: "sha:old rules" });
    expect(files.reading).toBe("the agent's rules");
    expect(textbox(ui.view, "Instructions").value).toBe("my rules");
    // reload shows the disk's text and keeps the user's own text beside it, read-only, to copy from
    await act(async () => { fireEvent.click(ui.view.getByRole("button", { name: "Reload" })); });
    await waitFor(() => expect(textbox(ui.view, "Instructions").value).toBe("the agent's rules"));
    expect(textbox(ui.view, "Your unsaved text").value).toBe("my rules");
    expect(textbox(ui.view, "Your unsaved text").readOnly).toBe(true);
    expect(writes().map((call) => call.method)).toEqual(["GET", "PUT", "GET"]);
    expect(ui.view.queryByRole("button", { name: "Reload" })).toBeNull();
    expect(ui.view.queryByRole("alert")).toBeNull();
    expect(document.activeElement).toBe(textbox(ui.view, "Instructions"));
    // a second conflict keeps the earlier kept text beside the latest one
    files.reading = "the agent's rules again";
    fireEvent.change(textbox(ui.view, "Instructions"), { target: { value: "newer rules" } });
    await act(async () => { fireEvent.click(ui.view.getByRole("button", { name: "Save" })); });
    await act(async () => { fireEvent.click(await ui.view.findByRole("button", { name: "Reload" })); });
    await waitFor(() => expect(textbox(ui.view, "Instructions").value).toBe("the agent's rules again"));
    expect(textbox(ui.view, "Your unsaved text").value).toBe("my rules\n\nnewer rules");
    // the reloaded version is the new base: the next save goes through
    fireEvent.change(textbox(ui.view, "Instructions"), { target: { value: "merged rules" } });
    await act(async () => { fireEvent.click(ui.view.getByRole("button", { name: "Save" })); });
    await waitFor(() => expect(files.reading).toBe("merged rules"));
    expect(writes().at(-1)!.body).toEqual({ text: "merged rules", base: "sha:the agent's rules again" });
    expect(ui.view.queryByRole("textbox", { name: "Your unsaved text" })).toBeNull();
  } finally { ui.stop(); }
});

// a late save or reload never replaces text typed after it started: save keeps the newer draft, reload locks the field
type Ui = Awaited<ReturnType<typeof openMenu>>;
const lateRows: { name: string; files: Record<string, string>; held: "PUT" | "GET"; start: (ui: Ui, files: Record<string, string>) => Promise<void>; editable: boolean; final: string }[] = [
  { name: "save", files: {}, held: "PUT", editable: true, final: "newer draft while saving",
    start: async (ui) => {
      fireEvent.change(textbox(ui.view, "Instructions"), { target: { value: "save this" } });
      await act(async () => { fireEvent.click(ui.view.getByRole("button", { name: "Save" })); });
    } },
  { name: "reload", files: { reading: "old rules" }, held: "GET", editable: false, final: "agent edit",
    start: async (ui, files) => {
      files.reading = "agent edit";
      fireEvent.change(textbox(ui.view, "Instructions"), { target: { value: "my rules" } });
      await act(async () => { fireEvent.click(ui.view.getByRole("button", { name: "Save" })); });
      await waitFor(() => expect(ui.view.getByRole("button", { name: "Reload" })).toBeTruthy());
      await act(async () => { fireEvent.click(ui.view.getByRole("button", { name: "Reload" })); });
    } },
];
for (const row of lateRows) {
  test(`a late ${row.name} never replaces text typed after it started`, async () => {
    const files = { ...row.files };
    const server = fakeServer([detailOf("reading", "Reading list")], files);
    let arm = false;
    let release = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await server.fetcher(input, init);
      if (arm && String(input).endsWith("/instructions") && (init?.method ?? "GET") === row.held) { arm = false; await gate; }
      return response;
    }) as typeof fetch;
    const ui = await openMenu(detailOf("reading", "Reading list"), server);
    try {
      await ui.choose("Instructions");
      await waitFor(() => expect(ui.view.queryByRole("textbox", { name: "Instructions" })).not.toBeNull());
      arm = true;
      await row.start(ui, files);
      const box = textbox(ui.view, "Instructions");
      expect(box.readOnly).toBe(!row.editable);
      if (row.editable) fireEvent.change(box, { target: { value: row.final } });
      await act(async () => { release(); await gate; });
      await waitFor(() => expect(server.calls.at(-1)?.method).toBe(row.held));
      await act(async () => {});
      expect(textbox(ui.view, "Instructions").value).toBe(row.final);
      expect(textbox(ui.view, "Instructions").readOnly).toBe(false);
      // the newer draft is still unsaved against what the save wrote
      if (row.editable) { expect(files.reading).toBe("save this"); expect(ui.view.getByRole("button", { name: "Save" }).getAttribute("aria-disabled")).toBeNull(); }
    } finally { ui.stop(); release(); }
  });
}

// rename and archive: the one PATCH, then the lists and the detail read again

test("rename sends the trimmed title once, the list reads it back, and focus returns to the menu button", async () => {
  const pages = [detailOf("reading", "Reading list")];
  const server = fakeServer(pages);
  const ui = await openMenu(detailOf("reading", "Reading list"), server);
  const patches = () => server.calls.filter((call) => call.method === "PATCH");
  try {
    // unchanged and blank titles are not sent
    await ui.choose("Rename…");
    await act(async () => { fireEvent.click(ui.view.getByRole("button", { name: "Rename" })); });
    expect(ui.view.queryByRole("dialog")).toBeNull();
    await ui.choose("Rename…");
    const input = textbox(ui.view, "Page title");
    expect(input.maxLength).toBe(200);
    fireEvent.change(input, { target: { value: "   " } });
    await act(async () => { fireEvent.submit(input); });
    expect(ui.view.getByRole("status").textContent).toBe("A page needs a title.");
    expect(patches()).toEqual([]);

    fireEvent.change(input, { target: { value: "  Books  " } });
    await act(async () => { fireEvent.submit(input); });
    await waitFor(() => expect(ui.view.queryByRole("dialog")).toBeNull());
    expect(patches()).toEqual([{ url: "/api/pages/reading", method: "PATCH", body: { title: "Books" } }]);
    await waitFor(() => expect(ui.catalog.getSnapshot().active.pages.map((page) => page.title)).toEqual(["Books"]));
    expect(ui.reloads()).toBe(1);
    expect(document.activeElement).toBe(ui.trigger);
  } finally { ui.stop(); }
});

test("a refused rename keeps the panel and the typed title with the server's reason", async () => {
  const server = fakeServer([detailOf("reading", "Reading list")], {}, { status: 400, text: "title must be at most 200 characters" });
  const ui = await openMenu(detailOf("reading", "Reading list"), server);
  try {
    await ui.choose("Rename…");
    fireEvent.change(textbox(ui.view, "Page title"), { target: { value: "Books" } });
    await act(async () => { fireEvent.submit(textbox(ui.view, "Page title")); });
    await waitFor(() => expect(ui.view.getByRole("alert").textContent).toBe("title must be at most 200 characters"));
    expect(textbox(ui.view, "Page title").value).toBe("Books");
    expect(ui.reloads()).toBe(0);
  } finally { ui.stop(); }
});

test("archive confirms first, moves the page to the archived list, and reads the page again; cancel writes nothing", async () => {
  const pages = [detailOf("reading", "Reading list"), detailOf("plan", "Plan")];
  const server = fakeServer(pages);
  const ui = await openMenu(detailOf("reading", "Reading list"), server);
  try {
    await ui.choose("Archive…");
    const dialog = ui.view.getByRole("dialog", { name: "Archive Reading list?" });
    expect(dialog.textContent).toContain("Its records, versions, and chats are kept, and you can restore it from Archived pages.");
    fireEvent.click(ui.view.getByRole("button", { name: "Cancel" }));
    expect(ui.view.queryByRole("dialog")).toBeNull();
    expect(server.calls.filter((call) => call.method === "PATCH")).toEqual([]);

    await ui.choose("Archive…");
    await act(async () => { fireEvent.click(ui.view.getByRole("button", { name: "Archive page" })); });
    expect(server.calls.filter((call) => call.method === "PATCH")).toEqual([{ url: "/api/pages/reading", method: "PATCH", body: { archived: true } }]);
    await waitFor(() => expect(ui.catalog.getSnapshot().archived.pages.map((page) => page.id)).toEqual(["reading"]));
    expect(ui.catalog.getSnapshot().active.pages.map((page) => page.id)).toEqual(["plan"]);
    expect(ui.reloads()).toBe(1);
  } finally { ui.stop(); }
});

test("a refused archive says why and leaves the page where it was; home has no Archive", async () => {
  const server = fakeServer([detailOf("reading", "Reading list")], {}, { status: 409, text: "home cannot be archived" });
  const ui = await openMenu(detailOf("reading", "Reading list"), server);
  try {
    await ui.choose("Archive…");
    await act(async () => { fireEvent.click(ui.view.getByRole("button", { name: "Archive page" })); });
    await waitFor(() => expect(ui.view.getByRole("alert").textContent).toBe("home cannot be archived"));
    expect(ui.catalog.getSnapshot().active.pages.map((page) => page.id)).toEqual(["reading"]);
    expect(ui.reloads()).toBe(0);
  } finally { ui.stop(); }
  cleanup();
  const home = await openMenu(detailOf("home", "Home"), fakeServer([detailOf("home", "Home")]));
  try {
    fireEvent.click(home.trigger);
    expect(home.view.getByRole("button", { name: "Rename…" })).toBeTruthy();
    expect(home.view.queryByRole("button", { name: "Archive…" })).toBeNull();
  } finally { home.stop(); }
});
