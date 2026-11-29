import "../test-dom";
// @ts-expect-error Bun supplies this module at test time; the web project does not install Bun types.
import { expect, test } from "bun:test";
import { ArchivedBar, PageCrumbMenu, type ChangedPage } from "./PageArchive";

const { act, createElement } = await import("react");
const { fireEvent, render, waitFor } = await import("@testing-library/react");

const page = { id: "reading", title: "reading list" };

function mockFetch(reply: (body: unknown) => Response | Promise<Response>) {
  const original = globalThis.fetch;
  const calls: Array<[string, string | undefined, unknown]> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = init?.body && JSON.parse(String(init.body));
    calls.push([String(input), init?.method, body]);
    return reply(body);
  }) as typeof fetch;
  return { calls, restore: () => { globalThis.fetch = original; } };
}

test("an archived page's bar says archived and restores it", async () => {
  const fetches = mockFetch(() => Response.json({ ...page, route: "/reading", archived_at: null }));
  const changed: ChangedPage[] = [];
  const view = render(createElement(ArchivedBar, { page, onChanged: (value: ChangedPage) => changed.push(value) }));
  try {
    const bar = view.getByRole("status");
    expect(bar.textContent).toStartWith("archived·restore");
    await act(async () => { fireEvent.click(view.getByRole("button", { name: "restore reading list" })); });
    await waitFor(() => expect(changed).toEqual([{ ...page, route: "/reading", archived_at: null }]), { timeout: 1000 });
    expect(fetches.calls).toEqual([["/api/pages/reading", "PATCH", { archived: false }]]);
  } finally {
    view.unmount();
    fetches.restore();
  }
});

test("a refused restore shows the server's reason", async () => {
  const fetches = mockFetch(() => new Response("page not found", { status: 404 }));
  const view = render(createElement(ArchivedBar, { page, onChanged: () => {} }));
  try {
    await act(async () => { fireEvent.click(view.getByRole("button", { name: "restore reading list" })); });
    await waitFor(() => expect(view.getByRole("alert").textContent).toBe("page not found"), { timeout: 1000 });
  } finally {
    view.unmount();
    fetches.restore();
  }
});

test("the header crumb menu renames and archives the page, and esc closes it", async () => {
  const fetches = mockFetch((body) => Response.json({ ...page, route: "/reading", archived_at: null, ...(body as object) }));
  const changed: unknown[] = [];
  const view = render(createElement(PageCrumbMenu, { page, onChanged: (value: ChangedPage) => changed.push(value) }));
  try {
    const trigger = view.getByRole("button", { name: "reading list" });
    fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    fireEvent.keyDown(view.getByRole("button", { name: "Rename page" }), { key: "Escape" });
    expect(view.queryByRole("button", { name: "Rename page" })).toBeNull();
    expect(document.activeElement).toBe(trigger);

    fireEvent.click(trigger);
    fireEvent.click(view.getByRole("button", { name: "Rename page" }));
    const input = view.getByRole("textbox", { name: "page title" }) as HTMLInputElement;
    expect(input.maxLength).toBe(200);
    fireEvent.change(input, { target: { value: "books" } });
    await act(async () => { fireEvent.keyDown(input, { key: "Enter" }); });
    // a blank title is not sent
    fireEvent.click(view.getByRole("button", { name: "reading list" }));
    fireEvent.click(view.getByRole("button", { name: "Rename page" }));
    fireEvent.change(view.getByRole("textbox", { name: "page title" }), { target: { value: "   " } });
    await act(async () => { fireEvent.keyDown(view.getByRole("textbox", { name: "page title" }), { key: "Enter" }); });

    fireEvent.click(view.getByRole("button", { name: "reading list" }));
    await act(async () => { fireEvent.click(view.getByRole("button", { name: "Archive page" })); });
    await waitFor(() => expect(changed).toHaveLength(2), { timeout: 1000 });
    expect(fetches.calls).toEqual([
      ["/api/pages/reading", "PATCH", { title: "books" }],
      ["/api/pages/reading", "PATCH", { archived: true }],
    ]);
  } finally {
    view.unmount();
    fetches.restore();
  }
});

// the crumb menu archives with a mouse click; the reply carries the archived page
async function archiveFromCrumb(view: ReturnType<typeof render>) {
  fireEvent.click(view.getByRole("button", { name: "reading list" }));
  await act(async () => { fireEvent.click(view.getByRole("button", { name: "Archive page" }), { detail: 1 }); });
}

test("after archive a status line names the page, says where it went, and focus lands on Undo", async () => {
  const fetches = mockFetch((body) => Response.json({ ...page, route: "/reading", archived_at: (body as { archived?: boolean }).archived ? "2026-01-01T00:00:00Z" : null }));
  const view = render(createElement(PageCrumbMenu, { page, onChanged: () => {} }));
  try {
    await archiveFromCrumb(view);
    const undo = await waitFor(() => view.getByRole("button", { name: "Undo" }), { timeout: 1000 });
    const status = undo.closest("[role=status]");
    expect(status?.textContent).toContain("Archived reading list");
    expect(status?.textContent).toContain("Find it later in Pages, under archived pages.");
    expect(document.activeElement).toBe(undo);
  } finally {
    view.unmount();
    fetches.restore();
  }
});

test("Undo restores with the same request as restore, once, and focus goes back to the page title", async () => {
  const fetches = mockFetch((body) => Response.json({ ...page, route: "/reading", archived_at: (body as { archived?: boolean }).archived ? "2026-01-01T00:00:00Z" : null }));
  const changed: ChangedPage[] = [];
  const view = render(createElement(PageCrumbMenu, { page, onChanged: (value: ChangedPage) => changed.push(value) }));
  try {
    await archiveFromCrumb(view);
    const undo = await waitFor(() => view.getByRole("button", { name: "Undo" }), { timeout: 1000 });
    // a double click sends one request
    await act(async () => { fireEvent.click(undo); fireEvent.click(undo); });
    await waitFor(() => expect(changed.at(-1)?.archived_at).toBeNull(), { timeout: 1000 });
    expect(fetches.calls).toEqual([
      ["/api/pages/reading", "PATCH", { archived: true }],
      ["/api/pages/reading", "PATCH", { archived: false }],
    ]);
    expect(view.queryByRole("button", { name: "Undo" })).toBeNull();
    expect(view.getAllByRole("status").map((node) => node.textContent).join("")).toContain("Restored reading list");
    expect(document.activeElement).toBe(view.getByRole("button", { name: "reading list" }));
  } finally {
    view.unmount();
    fetches.restore();
  }
});

test("a failed Undo says the page is still archived and offers a retry", async () => {
  let refuse = true;
  const fetches = mockFetch((body) => {
    const archived = (body as { archived?: boolean }).archived;
    if (!archived && refuse) return new Response("page not found", { status: 404 });
    return Response.json({ ...page, route: "/reading", archived_at: archived ? "2026-01-01T00:00:00Z" : null });
  });
  const changed: ChangedPage[] = [];
  const view = render(createElement(PageCrumbMenu, { page, onChanged: (value: ChangedPage) => changed.push(value) }));
  try {
    await archiveFromCrumb(view);
    await act(async () => { fireEvent.click(await waitFor(() => view.getByRole("button", { name: "Undo" }), { timeout: 1000 })); });
    const retry = await waitFor(() => view.getByRole("button", { name: "Try again" }), { timeout: 1000 });
    expect(retry.closest("[role=status]")?.textContent).toContain("Could not undo: page not found. The page is still archived.");
    expect(changed).toHaveLength(1);
    refuse = false;
    await act(async () => { fireEvent.click(retry); });
    await waitFor(() => expect(changed.at(-1)?.archived_at).toBeNull(), { timeout: 1000 });
  } finally {
    view.unmount();
    fetches.restore();
  }
});

const archiving = (body: unknown) => Response.json({ ...page, route: "/reading", archived_at: (body as { archived?: boolean }).archived ? "2026-01-01T00:00:00Z" : null });
// a browser turns an Enter keydown on a focused button into a click unless the keydown's default is prevented
const pressEnter = (target: HTMLElement, repeat: boolean) => { if (fireEvent.keyDown(target, { key: "Enter", repeat })) fireEvent.click(target, { detail: 0 }); };
const line = (view: ReturnType<typeof render>) => view.container.querySelector<HTMLElement>(".page-archive-undo");

test("holding Enter on Archive page does not also press Undo, and holding it on Undo does not open the menu", async () => {
  const fetches = mockFetch(archiving);
  const view = render(createElement(PageCrumbMenu, { page, onChanged: () => {} }));
  try {
    const trigger = view.getByRole("button", { name: "reading list" });
    pressEnter(trigger, false);
    await act(async () => { pressEnter(view.getByRole("button", { name: "Archive page" }), false); });
    const undo = await waitFor(() => view.getByRole("button", { name: "Undo" }), { timeout: 1000 });
    expect(document.activeElement).toBe(undo);
    // key repeat reaches the newly focused Undo
    await act(async () => { for (let i = 0; i < 5; i += 1) pressEnter(undo, true); });
    expect(fetches.calls).toEqual([["/api/pages/reading", "PATCH", { archived: true }]]);
    expect(line(view)?.textContent).toContain("Archived reading list");
    // a fresh press undoes; the held key then repeats on the title, which keeps its menu closed
    await act(async () => { pressEnter(undo, false); });
    await waitFor(() => expect(document.activeElement).toBe(trigger), { timeout: 1000 });
    for (let i = 0; i < 3; i += 1) pressEnter(trigger, true);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(fetches.calls).toHaveLength(2);
  } finally {
    view.unmount();
    fetches.restore();
  }
});

test("a failed archive shows the server's reason and no undo line", async () => {
  const fetches = mockFetch(() => new Response("page is home", { status: 409 }));
  const view = render(createElement(PageCrumbMenu, { page, onChanged: () => {} }));
  try {
    await archiveFromCrumb(view);
    await waitFor(() => expect(view.getByRole("alert").textContent).toBe("page is home"), { timeout: 1000 });
    expect(line(view)).toBeNull();
    expect(view.queryByRole("button", { name: "Undo" })).toBeNull();
  } finally {
    view.unmount();
    fetches.restore();
  }
});

test("the undo line sits below the ArchivedBar and carries no tooltip from the crumb", async () => {
  const fetches = mockFetch(archiving);
  const archived = { ...page, archived_at: "2026-01-01T00:00:00Z" };
  const view = render(createElement("div", null, createElement("span", { title: "reading list" }, createElement(PageCrumbMenu, { page, onChanged: () => {} })), createElement(ArchivedBar, { page: archived, onChanged: () => {} })));
  try {
    const bar = view.container.querySelector<HTMLElement>(".page-archived-bar")!;
    bar.getBoundingClientRect = () => ({ top: 48, bottom: 132, left: 0, right: 390, width: 390, height: 84, x: 0, y: 48 }) as DOMRect;
    await archiveFromCrumb(view);
    await waitFor(() => view.getByRole("button", { name: "Undo" }), { timeout: 1000 });
    expect(line(view)?.style.top).toBe("132px");
    expect(line(view)?.getAttribute("title")).toBe("");
  } finally {
    view.unmount();
    fetches.restore();
  }
});

test("a restore from the ArchivedBar closes the line, so it never says Archived about a restored page", async () => {
  const fetches = mockFetch(archiving);
  const props = (archived_at: string | null) => ({ page: { ...page, archived_at }, onChanged: () => {} });
  const view = render(createElement(PageCrumbMenu, props(null)));
  try {
    await archiveFromCrumb(view);
    const undo = await waitFor(() => view.getByRole("button", { name: "Undo" }), { timeout: 1000 });
    view.rerender(createElement(PageCrumbMenu, props("2026-01-01T00:00:00Z")));
    expect(line(view)?.hasAttribute("data-open")).toBe(true);
    view.rerender(createElement(PageCrumbMenu, props(null)));
    expect(line(view)?.hasAttribute("data-open")).toBe(false);
    expect(document.activeElement).not.toBe(undo);
    expect(document.activeElement).toBe(view.getByRole("button", { name: "reading list" }));
  } finally {
    view.unmount();
    fetches.restore();
  }
});

test("while the undo is in flight the button says Undoing… and is disabled", async () => {
  let answer!: () => void;
  const fetches = mockFetch((body) => (body as { archived?: boolean }).archived ? archiving(body) : new Promise<Response>((resolve) => { answer = () => resolve(archiving(body)); }));
  const view = render(createElement(PageCrumbMenu, { page, onChanged: () => {} }));
  try {
    await archiveFromCrumb(view);
    await act(async () => { fireEvent.click(await waitFor(() => view.getByRole("button", { name: "Undo" }), { timeout: 1000 }), { detail: 1 }); });
    const busy = view.getByRole("button", { name: "Undoing…" });
    expect(busy.getAttribute("aria-disabled")).toBe("true");
    await act(async () => { answer(); });
    await waitFor(() => expect(line(view)?.textContent).toContain("Restored reading list"), { timeout: 1000 });
  } finally {
    view.unmount();
    fetches.restore();
  }
});

test("a keyboard Esc or Undo closes a pointer-opened line with no exit motion", async () => {
  const fetches = mockFetch(archiving);
  const view = render(createElement(PageCrumbMenu, { page, onChanged: () => {} }));
  try {
    await archiveFromCrumb(view);
    const undo = await waitFor(() => view.getByRole("button", { name: "Undo" }), { timeout: 1000 });
    expect(line(view)?.hasAttribute("data-motion")).toBe(true);
    fireEvent.keyDown(undo, { key: "Escape" });
    expect(line(view)?.hasAttribute("data-open")).toBe(false);
    expect(line(view)?.hasAttribute("data-motion")).toBe(false);

    await archiveFromCrumb(view);
    const again = await waitFor(() => view.getByRole("button", { name: "Undo" }), { timeout: 1000 });
    expect(line(view)?.hasAttribute("data-motion")).toBe(true);
    await act(async () => { fireEvent.click(again, { detail: 0 }); });
    await waitFor(() => expect(line(view)?.textContent).toContain("Restored reading list"), { timeout: 1000 });
    expect(line(view)?.hasAttribute("data-motion")).toBe(false);
  } finally {
    view.unmount();
    fetches.restore();
  }
});
