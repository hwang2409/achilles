import "../test-dom";
// @ts-expect-error Bun supplies this module at test time; the web project does not install Bun types.
import { expect, test } from "bun:test";
import type { ZetaClient } from "@fulcrum/zeta";
import { ACCOUNT_LIST_IDLE_FEATURE } from "../zeta/accounts";
import { CreateLanding } from "./CreateLanding";

const { createElement, useRef, useState } = await import("react");
const { fireEvent, render, waitFor } = await import("@testing-library/react");

test("a guessed missing login shows a hint but keeps the build button and submit", async () => {
  // claude with no anthropic account: an API-key setup looks exactly like this, so the guess must not block the build
  const client = {
    features: [ACCOUNT_LIST_IDLE_FEATURE],
    request: async (method: string) => method === "state_settings"
      ? { model: null, provider: "claude", approval_mode: "ask", max_depth: 3 }
      : { revision: "0".repeat(64), data: { accounts: [] } },
  } as unknown as ZetaClient;
  let starts = 0;
  const build = { draft: "a reading list", setDraft() {}, start: async () => { starts += 1; }, pending: false, locked: false, unavailable: false, error: null, approvalMode: "ask" };
  const nav = { catalog: { items: [], error: null, loading: false, reload() {} }, pageCatalog: { items: [], error: null } };
  const activity = { rows: [], stale: false, refresh() {}, onScreen() {} };
  const view = render(createElement(CreateLanding, { client, build, nav, activity } as unknown as Parameters<typeof CreateLanding>[0]));
  try {
    await waitFor(() => expect(view.getByTestId("login-hint").textContent).toContain("zeta login anthropic"), { timeout: 1000 });
    fireEvent.click(view.getByRole("button", { name: "build page" }));
    expect(starts).toBe(1);
  } finally {
    view.unmount();
  }
});

// N6: a stand-in build owner with a real draft state; start records the request it was given, else the draft it rendered with,
// and ignores a second start while one runs, as useActiveChat's start does.
// a row whose build history held the whole first message has `request`; a row with only its title (`{}`) is unknown
const failed = (id: string, updated_at: string, more: Record<string, unknown> = { request: "a synthetic reading list" }, first_title = "a synthetic reading list") => ({
  chat: { session_id: id, purpose: "page_build", page_id: "home", page_route: "/", page_title: "home", title: first_title, first_title, last_state: "idle", created_at: updated_at, updated_at },
  state: "failed", reason: null, results: [], tools: [], why: "Page build isolation is unavailable", ...more,
});
const longRequest = "a synthetic long request ".repeat(10).trim();
// the stored title: the first 200 characters, stripped by the server (here it ends on a space, so 199 are kept)
const cutTitle = Array.from(longRequest).slice(0, 200).join("").trim();
const madePage = (n: number) => ({ id: `p${n}`, route: `/made-${n}`, title: `made ${n}`, created_at: "2030-01-01", updated_at: "2030-01-01", create_mode: false, chat_count: 0, created_by_route: "/" });

function mountLanding({ rows = [] as unknown[], pages = [] as unknown[], locked = false, fail = false } = {}) {
  const starts: string[] = [];
  function Landing() {
    const [draft, setDraft] = useState("");
    const [pending, setPending] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [retrying, setRetrying] = useState<string | undefined>(undefined);
    const running = useRef(false);
    const build = { draft, setDraft, pending, locked, retrying, unavailable: pending, error, approvalMode: "ask",
      start: async (request?: string) => {
        if (running.current) return;
        running.current = true; starts.push(request ?? draft); setPending(true);
        if (fail) { await Promise.resolve(); running.current = false; setPending(false); setRetrying(request ?? draft); setError("zeta is not connected; try again when it reconnects"); }
      } };
    const nav = { catalog: { items: [], error: null, loading: false, reload() {} }, pageCatalog: { items: pages, error: null } };
    const activity = { rows, stale: false, refresh() {}, onScreen() {} };
    return createElement(CreateLanding, { client: null, build, nav, activity } as unknown as Parameters<typeof CreateLanding>[0]);
  }
  return { view: render(createElement(Landing)), starts };
}

test("N6: a failed build row says why, and Try again starts the same request once, even on a double click", async () => {
  const { view, starts } = mountLanding({ rows: [failed("b1", "2030-01-02T10:00:00Z")] });
  try {
    const row = view.container.querySelector('li[data-state="failed"]')!;
    expect(row.textContent).toContain("Page build isolation is unavailable");
    for (const button of view.queryAllByRole("button", { name: "Try again" })) { fireEvent.click(button); fireEvent.click(button); }
    await waitFor(() => expect(starts).toEqual(["a synthetic reading list"]), { timeout: 1000 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(starts).toEqual(["a synthetic reading list"]);
  } finally {
    view.unmount();
  }
});

test("N6: two builds of the same request show as one row with its number of tries", () => {
  const { view } = mountLanding({ rows: [failed("b2", "2030-01-02T10:01:00Z"), failed("b1", "2030-01-02T10:00:00Z")] });
  try {
    const rows = view.container.querySelectorAll("section[aria-labelledby='create-open'] > ul > li");
    expect([...rows].map((row) => row.textContent?.includes("2 tries"))).toEqual([true]);
  } finally {
    view.unmount();
  }
});

test("N6: made here lists every page made from Create in the loaded catalog", () => {
  const { view } = mountLanding({ pages: [1, 2, 3, 4, 5].map(madePage) });
  try {
    expect(view.container.querySelectorAll(".create-made li").length).toBe(5);
  } finally {
    view.unmount();
  }
});

test("N6: Try again builds the failed request at once and leaves the text the user typed in the box", async () => {
  const { view, starts } = mountLanding({ rows: [failed("b1", "2030-01-02T10:00:00Z")] });
  try {
    const box = view.getByRole("textbox", { name: "describe your page" }) as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "my own half-typed idea" } });
    fireEvent.click(view.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(starts).toEqual(["a synthetic reading list"]), { timeout: 1000 });
    expect(box.value).toBe("my own half-typed idea");
    expect(view.queryByText("This replaces the text in the box.")).toBeNull();
  } finally {
    view.unmount();
  }
});

// old builds started before build tracking stay plain chats, so an empty list must not claim no build ever ran
test("N6: empty lists say what to do without claiming nothing was ever built", () => {
  const { view } = mountLanding();
  try {
    expect(view.getByText("Your builds will show in this list. Describe a page above and press build page.")).toBeTruthy();
    expect(view.getByText("Pages you build appear here.")).toBeTruthy();
    expect(view.container.textContent).not.toMatch(/No builds yet|No pages made/);
  } finally {
    view.unmount();
  }
});

test("N6: Try again builds the whole request the build history holds, not its 200-character title", async () => {
  const { view, starts } = mountLanding({ rows: [failed("b1", "2030-01-02T10:00:00Z", { request: longRequest }, cutTitle)] });
  try {
    fireEvent.click(view.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(starts).toEqual([longRequest]), { timeout: 1000 });
  } finally {
    view.unmount();
  }
});

test("N6: a request known only by its cut title goes in the box for a check and does not start", async () => {
  const { view, starts } = mountLanding({ rows: [failed("b1", "2030-01-02T10:00:00Z", {}, cutTitle)] });
  try {
    const box = view.getByRole("textbox", { name: "describe your page" }) as HTMLTextAreaElement;
    fireEvent.click(view.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(box.value).toBe(cutTitle), { timeout: 1000 });
    expect(document.activeElement).toBe(box);
    expect(view.container.querySelector("#create-build-status")!.textContent).toContain("Only the title of this build was saved, and it may be cut");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(starts).toEqual([]);
  } finally {
    view.unmount();
  }
});

test("N6: a cut request never replaces text the user typed", async () => {
  const { view, starts } = mountLanding({ rows: [failed("b1", "2030-01-02T10:00:00Z", {}, cutTitle)] });
  try {
    const box = view.getByRole("textbox", { name: "describe your page" }) as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "my own half-typed idea" } });
    fireEvent.click(view.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(view.container.querySelector("#create-build-status")!.textContent).toContain("Empty the box"), { timeout: 1000 });
    expect(box.value).toBe("my own half-typed idea");
    expect(starts).toEqual([]);
  } finally {
    view.unmount();
  }
});

test("N6: when the form's own build must be retried first, Try again says so", () => {
  const { view } = mountLanding({ rows: [failed("b1", "2030-01-02T10:00:00Z")], locked: true });
  try {
    const button = view.getByRole("button", { name: "Try again" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(document.getElementById(button.getAttribute("aria-describedby") ?? "")?.textContent).toBe("Retry the build above first.");
  } finally {
    view.unmount();
  }
});

test("N6: a Try again that fails to start moves focus to the box above the error", async () => {
  const { view } = mountLanding({ rows: [failed("b1", "2030-01-02T10:00:00Z")], fail: true });
  try {
    const button = view.getByRole("button", { name: "Try again" });
    button.focus();
    fireEvent.click(button);
    await waitFor(() => expect(view.getByRole("alert").textContent).toContain("not connected"), { timeout: 1000 });
    expect(document.activeElement).toBe(view.getByRole("textbox", { name: "describe your page" }));
  } finally {
    view.unmount();
  }
});

test("N6: only failed builds fold in as tries; two finished builds of the same text keep their own rows", () => {
  const done = (id: string, at: string) => ({ ...failed(id, at), state: "done", why: undefined });
  const { view } = mountLanding({ rows: [done("b4", "2030-01-02T10:03:00Z"), failed("b3", "2030-01-02T10:02:00Z"), done("b2", "2030-01-02T10:01:00Z"), failed("b1", "2030-01-02T10:00:00Z")] });
  try {
    const rows = [...view.container.querySelectorAll("section[aria-labelledby='create-open'] > ul > li")];
    expect(rows.map((row) => [row.getAttribute("data-state"), /(\d) tries/.exec(row.textContent ?? "")?.[1] ?? "1"])).toEqual([["done", "3"], ["done", "1"]]);
  } finally {
    view.unmount();
  }
});

test("N6: a short title is no proof of the whole request (a cut can end in a run of spaces), so it goes in the box for a check", async () => {
  const { view, starts } = mountLanding({ rows: [failed("b1", "2030-01-02T10:00:00Z", {})] });
  try {
    const box = view.getByRole("textbox", { name: "describe your page" }) as HTMLTextAreaElement;
    fireEvent.click(view.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(box.value).toBe("a synthetic reading list"), { timeout: 1000 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(starts).toEqual([]);
  } finally {
    view.unmount();
  }
});

test("N6: a request known only by its title is never a grouping key", () => {
  const { view } = mountLanding({ rows: [failed("b4", "2030-01-02T10:03:00Z", {}, cutTitle), failed("b3", "2030-01-02T10:02:00Z", {}, cutTitle),
    failed("b2", "2030-01-02T10:01:00Z", {}), failed("b1", "2030-01-02T10:00:00Z", {})] });
  try {
    const rows = view.container.querySelectorAll("section[aria-labelledby='create-open'] > ul > li");
    expect([...rows].map((row) => row.textContent?.includes("tries"))).toEqual([false, false, false, false]);
  } finally {
    view.unmount();
  }
});

test("N6: after a failed Try again, the status names the request retry build sends, not the text in the box", async () => {
  const { view, starts } = mountLanding({ rows: [failed("b1", "2030-01-02T10:00:00Z")], fail: true });
  try {
    const box = view.getByRole("textbox", { name: "describe your page" }) as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "my own half-typed idea" } });
    fireEvent.click(view.getByRole("button", { name: "Try again" }));
    const status = view.container.querySelector("#create-build-status")!;
    await waitFor(() => expect(status.textContent).toContain("zeta is not connected"), { timeout: 1000 });
    expect(status.textContent).toContain("Retry build sends the earlier request again: “a synthetic reading list”");
    expect(box.value).toBe("my own half-typed idea");
    expect(starts).toEqual(["a synthetic reading list"]);
  } finally {
    view.unmount();
  }
});

test("N6: a failed build of the box's own text adds no retry line", async () => {
  const { view } = mountLanding({ fail: true });
  try {
    const box = view.getByRole("textbox", { name: "describe your page" }) as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "a synthetic expense tracker" } });
    fireEvent.click(view.getByRole("button", { name: "build page" }));
    const status = view.container.querySelector("#create-build-status")!;
    await waitFor(() => expect(status.textContent).toContain("zeta is not connected"), { timeout: 1000 });
    expect(view.queryByTestId("build-retrying")).toBeNull();
  } finally {
    view.unmount();
  }
});
