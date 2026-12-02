import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, test } from "bun:test";
import { App } from "./App";
import { createActiveChatOwner } from "./chat/activeChatOwner";
import { createChatCatalogOwner } from "./chat/chatCatalogOwner";
import type { Connection } from "./zeta/connection";
import { createPageCatalogOwner } from "./pages/pageCatalogOwner";
import { createPageDetailOwner } from "./pages/pageDetailOwner";
import { patchChat } from "./zeta/rowState";
import { createMode } from "./pages/createMode";

const catalog = () => createChatCatalogOwner({ fetcher: async () => Response.json({ chats: [], next: null }) });
// a zeta that never connects: home and its palette need no session
const connection = { state: { phase: "connecting", attempt: 0, lost: false }, client: null, subscribe: () => () => {} } as unknown as Connection;
const owners = () => ({
  pages: createPageCatalogOwner({ fetcher: async () => Response.json({ pages: [], next: null }) }), page: createPageDetailOwner(),
  connection, chat: createActiveChatOwner(connection),
});

afterEach(cleanup);

test("renders the achilles main landmark", () => {
  render(<App catalog={catalog()} {...owners()} />);
  expect(screen.getByRole("main", { name: "achilles" }).textContent).toContain("New tab");
});

// Escape fires cancel on the dialog; a caller may read focus in the same task, so no frame is awaited.
function escapePalette() {
  act(() => { fireEvent(screen.getByRole("dialog", { hidden: true }), new Event("cancel", { cancelable: true })); });
}

test("closing the palette returns focus to its opener at once", () => {
  render(<App catalog={catalog()} {...owners()} />);
  const triggers = screen.getAllByRole("button", { name: "Open command palette" });
  fireEvent.click(triggers[1]);
  escapePalette();
  expect(document.activeElement).toBe(triggers[1]);

  // fresh load: nothing is focused, so Ctrl+K falls back to a palette trigger
  (document.activeElement as HTMLElement).blur();
  expect(document.activeElement).toBe(document.body);
  fireEvent.keyDown(window, { key: "k", ctrlKey: true });
  escapePalette();
  expect(triggers).toContain(document.activeElement as HTMLButtonElement);

  const tab = screen.getByRole("button", { name: "New tab" });
  tab.focus();
  fireEvent.keyDown(window, { key: "k", ctrlKey: true });
  escapePalette();
  expect(document.activeElement).toBe(tab);
});

test("a chat write reloads the chat list, so home and the status bar show its approval at once", async () => {
  let state: string | null = null;
  const chats = createChatCatalogOwner({ fetcher: async (input) => Response.json({ chats: String(input).includes("archived=1") ? [] : [{
    session_id: "s1", page_id: "home", page_title: "Home", purpose: "chat", title: "deploy check", first_title: null,
    updated_at: "2026-01-01T00:00:00Z", last_state: state, state_version: 1,
  }], next: null }) });
  render(<App catalog={chats} {...owners()} />);
  await screen.findByText("deploy check");
  expect(screen.queryByText("Waiting on you")).toBeNull();
  state = "approval";
  await act(() => patchChat("s1", { last_state: "approval" }, async () => new Response(null, { status: 200 })));
  expect((await screen.findByRole("heading", { name: /Waiting on you/ })).textContent).toBe("Waiting on you1");
  expect(screen.getByRole("contentinfo", { name: "Workspace status" }).textContent).toContain("1 approval");
});

test("an archived chat waiting on an approval is still counted on home and in the status bar", async () => {
  const chats = createChatCatalogOwner({ fetcher: async (input) => Response.json({ chats: String(input).includes("archived=1") ? [{
    session_id: "s2", page_id: "home", page_title: "Home", purpose: "chat", title: "old deploy", first_title: null,
    updated_at: "2026-01-01T00:00:00Z", last_state: "approval", state_version: 1, archived_at: "2026-01-02T00:00:00Z",
  }] : [], next: null }) });
  render(<App catalog={chats} {...owners()} />);
  expect((await screen.findByRole("heading", { name: /Waiting on you/ })).textContent).toBe("Waiting on you1");
  expect(screen.getByRole("contentinfo", { name: "Workspace status" }).textContent).toContain("1 approval");
});

test("Home opens the exact failing page's Health once without changing ordinary page links", async () => {
  const failing = { id: "f1", route: "/stock", title: "Stock check", failing_jobs: 1 };
  const healthy = { id: "a1", route: "/daily", title: "Daily check", failing_jobs: 0 };
  const fetcher = async (input: RequestInfo | URL) => {
    const url = new URL(String(input), location.origin);
    if (url.pathname === "/api/pages") return Response.json({ pages: url.searchParams.get("archived") === "1" ? [] : [failing, healthy], next: null });
    if (url.pathname === `/api/pages/${failing.id}/events`) {
      return Response.json({ events: [{ id: 1, kind: "handler", state: "error", summary: "Synthetic stock failure" }] });
    }
    return Response.json([failing, healthy].find((page) => url.pathname === `/api/pages/${page.id}`) ?? { id: "home", route: "/", title: "Home" });
  };
  const mount = () => render(<App catalog={catalog()} {...owners()} pages={createPageCatalogOwner({ fetcher })} page={createPageDetailOwner({ fetcher })} />);
  const fetch = globalThis.fetch;
  const address = location.href;
  const state = history.state;
  globalThis.fetch = fetcher as typeof fetch;
  history.replaceState(null, "", "/");
  try {
    const ui = mount();
    const row = await screen.findByRole("link", { name: "failed Stock check 1 failing job" });
    expect(row.getAttribute("href")).toBe("/pages/f1?panel=health");
    expect(screen.queryByRole("link", { name: /failed Daily check/ })).toBeNull();
    const length = history.length;
    fireEvent.click(row);
    const health = await screen.findByRole("dialog", { name: "Health" });
    expect(await within(health).findByText("Synthetic stock failure")).toBeTruthy();
    expect(location.pathname + location.search).toBe("/pages/f1");
    expect(history.length).toBe(length + 1);
    fireEvent.click(within(health).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog", { name: "Health" })).toBeNull();

    act(() => history.back());
    await screen.findByRole("heading", { name: /Waiting on you/ });
    act(() => history.forward());
    await screen.findByRole("heading", { name: "Stock check" });
    expect(screen.queryByRole("dialog", { name: "Health" })).toBeNull();

    ui.unmount();
    const reloaded = mount(); // the router starts again from the current address, as on reload
    await screen.findByRole("heading", { name: "Stock check" });
    expect(screen.queryByRole("dialog", { name: "Health" })).toBeNull();

    const sidebar = within(screen.getByRole("complementary", { name: "Workspace sidebar" }));
    for (const page of [healthy, failing]) {
      const link = sidebar.getByRole("link", { name: new RegExp(page.title) });
      expect(link.getAttribute("href")).toBe(`/pages/${page.id}`);
      fireEvent.click(link);
      await waitFor(() => expect(screen.getByRole("region", { name: page.title })).toBeTruthy());
      expect(screen.queryByRole("dialog", { name: "Health" })).toBeNull();
    }

    reloaded.unmount();
    history.replaceState(null, "", `${row.getAttribute("href")}&source=fixture#details`);
    mount(); // opening the row's native href (for example, in a new tab)
    await screen.findByRole("dialog", { name: "Health" });
    expect(location.pathname + location.search + location.hash).toBe("/pages/f1?source=fixture#details");
  } finally {
    cleanup();
    createMode.select("unread");
    sessionStorage.removeItem("achilles.open-tabs");
    localStorage.removeItem("achilles.last-tabs");
    history.replaceState(state, "", address);
    globalThis.fetch = fetch;
  }
});

test("Ctrl or Command+. does not change create mode behind an open dialog", async () => {
  const writes: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === "POST") writes.push(url);
    if (url === "/api/pages/unread") return new Response(null, { status: 404 });
    if (url === "/api/pages/home") return Response.json({ id: "home", route: "/", title: "Home", create_mode: false });
    return Response.json({ ok: true });
  }) as typeof fetch;
  try {
    render(<App catalog={catalog()} {...owners()} />);
    fireEvent.click(screen.getAllByRole("button", { name: "Open command palette" })[1]);
    await screen.findByText(/Create mode: off/);
    fireEvent.keyDown(window, { key: ".", ctrlKey: true });
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(writes).toEqual([]);
  } finally {
    // the app's one create mode owner outlives this render: leave it unread for later files
    cleanup();
    createMode.select("unread");
    globalThis.fetch = realFetch;
  }
});

test("the palette finds a page beyond the loaded rows through the server's title search", async () => {
  const queries: string[] = [];
  const pages = createPageCatalogOwner({ fetcher: async (input) => {
    const q = new URL(String(input), "http://achilles.test").searchParams.get("q");
    if (q !== null) queries.push(q);
    const plant = { id: "p108", route: "/plant", title: "Plant watering schedule", updated_at: "", archived_at: null, failing_jobs: 0 };
    return Response.json({ pages: q?.includes("plant") ? [plant] : [], next: q === null ? "more" : null });
  } });
  render(<App catalog={catalog()} {...owners()} pages={pages} />);
  fireEvent.click(screen.getAllByRole("button", { name: "Open command palette" })[1]);
  const input = await screen.findByRole("combobox");
  fireEvent.change(input, { target: { value: "pla" } });
  fireEvent.change(input, { target: { value: "Plant" } });
  expect((await screen.findByRole("option", { name: /Plant watering schedule/ })).textContent).toContain("page");
  expect(queries).toEqual(["plant"]);
  expect(screen.queryByText("No matches")).toBeNull();
});
