import "./test-dom";
import { afterEach, expect, test } from "bun:test";
import { act, createElement } from "react";
import { PageChatCatalog, type Chat } from "./surface/AgentNavAdapter";
import { PageChatHeader } from "./PageChatHeader";
import { patchChat } from "./zeta/rowState";

const { fireEvent, render } = await import("@testing-library/react");
const row = (id: string, page_id = "page", title = id, updated_at = "2026-01-01T12:00:00"): Chat => ({ session_id: id, purpose: "chat", page_id, page_route: "/fixture", page_title: "fixture", title, last_state: "idle", created_at: updated_at, updated_at });
const longTitle = "notes on a very long synthetic reading list ".repeat(4).trim();
const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

// the server's page list, newest first: `pages` of the page's chats, `next` names the following one
function serve(pages: Chat[][], { fail = () => false, madeFrom = null as { route: string; title: string } | null }: { fail?: () => boolean; madeFrom?: { route: string; title: string } | null } = {}) {
  const urls: URL[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://fixture");
    urls.push(url);
    if (init?.method === "PATCH") return new Response("{}");
    if (fail()) return new Response("{}", { status: 500 });
    const at = Number(url.searchParams.get("before") ?? 0);
    return Response.json({ chats: pages[at] ?? [], next: at + 1 < pages.length ? String(at + 1) : null, approval_count: 0, made_from: madeFrom });
  }) as typeof fetch;
  return urls;
}

function setup({ catalogChats = [] as Chat[], sessionId = "current" } = {}) {
  const called: string[] = [];
  const value = { chats: catalogChats, loading: false, error: false, next: null, reload: () => {}, more: () => {}, clearSearch: () => called.push("clearSearch"), builds: [], onScreen: () => {} };
  const app = render(createElement(PageChatCatalog.Provider, { value }, createElement(PageChatHeader, {
    pageId: "page", sessionId, title: "fixture", state: "idle", stateLabel: "idle", onSelect: (chat) => called.push(chat.session_id), newChat: () => {}, close: () => called.push("close"), closeRef: null,
  })));
  return { app, called };
}
const settle = () => act(async () => { for (let turn = 0; turn < 5; turn++) await Promise.resolve(); });
const trigger = (app: ReturnType<typeof render>) => app.container.querySelector<HTMLElement>('[aria-haspopup="listbox"]')!;
const titles = (app: ReturnType<typeof render>) => app.queryAllByRole("option").map((node) => node.firstElementChild?.textContent);

test("an old page lists its own chats though the sidebar holds 50 newer chats of another page", async () => {
  const urls = serve([[row("third", "page", "third", "2026-01-03"), row("second", "page", "second", "2026-01-02"), row("first", "page", "first", "2026-01-01")]]);
  const { app } = setup({ catalogChats: Array.from({ length: 50 }, (_, index) => row(`busy-${index}`, "busy")) });
  try {
    await settle();
    fireEvent.click(trigger(app));
    await settle();
    expect(titles(app)).toEqual(["third", "second", "first"]);
    expect(urls[0]?.pathname).toBe("/api/chats");
    expect(Object.fromEntries(urls[0]!.searchParams)).toEqual({ page: "page", include: "current", limit: "20" });
  } finally { app.unmount(); }
});

test("earlier chats is a visible named button beside new chat, before anything opens", async () => {
  serve([[row("current"), row("older")]]);
  const { app } = setup();
  try {
    await settle();
    const earlier = app.getByRole("button", { name: "Earlier chats (1)" });
    expect(earlier.textContent).toBe("Earlier chats (1)");
    expect(earlier.getAttribute("aria-haspopup")).toBe("listbox");
    expect(earlier.nextElementSibling).toBe(app.getByRole("button", { name: "New chat" }));
    expect(app.queryByRole("listbox")).toBeNull();
  } finally { app.unmount(); }
});

test("opening earlier chats leaves the sidebar search alone", async () => {
  serve([[row("current"), row("older")]]);
  const { app, called } = setup();
  try {
    await settle();
    fireEvent.click(trigger(app));
    await settle();
    expect(app.getByRole("listbox")).toBeTruthy();
    expect(called).not.toContain("clearSearch");
  } finally { app.unmount(); }
});

test("rows are newest first and mark the open chat; a state shows only when it is not idle", async () => {
  serve([[{ ...row("recent", "page", longTitle, "2026-01-03"), last_state: "approval" }, row("current", "page", "current", "2026-01-02"), row("older", "page", "older", "2026-01-01")]]);
  const { app } = setup();
  try {
    await settle();
    fireEvent.click(trigger(app));
    await settle();
    const rows = app.getAllByRole("option");
    expect(titles(app)).toEqual([longTitle, "current", "older"]);
    expect(rows.map((node) => node.getAttribute("aria-selected"))).toEqual(["false", "true", "false"]);
    expect(rows[0]!.firstElementChild?.getAttribute("title")).toBe(longTitle);
    expect(rows[0]!.textContent).toContain("needs you");
    expect(rows[2]!.textContent).not.toContain("idle");
    expect(document.activeElement).toBe(rows[1]);
  } finally { app.unmount(); }
});

test("keyboard, load older for this page, and choosing a chat", async () => {
  const urls = serve([[row("current"), row("older")], [row("oldest")]]);
  const { app, called } = setup();
  try {
    await settle();
    expect(app.getByRole("button", { name: "Earlier chats (1+)" })).toBeTruthy();
    fireEvent.click(trigger(app));
    await settle();
    const rows = app.getAllByRole("option");
    fireEvent.keyDown(rows[1]!, { key: "Home" });
    expect(document.activeElement).toBe(rows[0]);
    fireEvent.keyDown(rows[0]!, { key: "End" });
    expect(document.activeElement?.textContent).toBe("Load older");
    fireEvent.click(document.activeElement!);
    await settle();
    expect(urls.at(-1)?.searchParams.get("page")).toBe("page");
    expect(urls.at(-1)?.searchParams.get("before")).toBe("1");
    expect(titles(app)).toEqual(["current", "older", "oldest"]);
    expect(app.queryByText("Load older")).toBeNull();
    fireEvent.keyDown(app.getAllByRole("option")[0]!, { key: "End" });
    fireEvent.click(document.activeElement!);
    expect(called).toEqual(["oldest"]);
    expect(app.queryByRole("listbox")).toBeNull();
  } finally { app.unmount(); }
});

test("a chat write loads the list again; a failed load offers retry", async () => {
  let failing = false;
  const pages = [[row("current")]];
  const urls = serve(pages, { fail: () => failing });
  const { app } = setup();
  try {
    await settle();
    expect(app.queryByRole("button", { name: /Earlier chats/ })).toBeNull();
    expect(app.getByRole("button", { name: "New chat" })).toBeTruthy();
    pages[0] = [row("renamed"), row("current")];
    await act(async () => { await patchChat("renamed", { title: "renamed" }); });
    await settle();
    expect(urls.filter((url) => url.searchParams.get("page")).length).toBe(2);
    fireEvent.click(app.getByRole("button", { name: "Earlier chats (1)" }));
    await settle();
    expect(titles(app)).toEqual(["renamed", "current"]);
    failing = true;
    await act(async () => { await patchChat("renamed", { title: "again" }); });
    await settle();
    expect(app.getByText("Could not load chats")).toBeTruthy();
    failing = false;
    fireEvent.click(app.getByRole("button", { name: "Retry" }));
    await settle();
    expect(app.queryByText("Could not load chats")).toBeNull();
  } finally { app.unmount(); }
});

test("a page built from a chat on another page says where that chat lives", async () => {
  serve([[row("current")]], { madeFrom: { route: "/", title: "home" } });
  const { app } = setup();
  try {
    await settle();
    fireEvent.click(app.getByRole("button", { name: "Earlier chats (0)" }));
    await settle();
    const link = app.getByRole("link", { name: "home" });
    expect(link.getAttribute("href")).toBe("/");
    expect(link.parentElement?.textContent).toBe("This page was made from a chat on home. Its chats are listed there.");
    expect(app.queryByText("No chats on this page yet")).toBeNull();
    fireEvent.keyDown(document.activeElement!, { key: "End" });
    expect(document.activeElement).toBe(link);
  } finally { app.unmount(); }
});

test("the chat list consumes Escape before the page chat sheet", async () => {
  serve([[row("current"), row("older")]]);
  const { app } = setup();
  const sheetEscape = (event: KeyboardEvent) => { if (event.key === "Escape" && !event.defaultPrevented) escaped++; };
  let escaped = 0;
  window.addEventListener("keydown", sheetEscape);
  try {
    await settle();
    const button = trigger(app);
    fireEvent.click(button);
    await settle();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(app.queryByRole("listbox")).toBeNull();
    expect(document.activeElement).toBe(button);
    expect(escaped).toBe(0);
    act(() => { fireEvent.keyDown(button, { key: "Escape" }); });
    expect(escaped).toBe(1);
  } finally { window.removeEventListener("keydown", sheetEscape); app.unmount(); }
});
