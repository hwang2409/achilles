import "../test-dom";
import { afterAll, afterEach, expect, setSystemTime, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { AppShell } from "../AppShell";
import { ShellDockSlot } from "./ModuleState";
import { chatsRoute } from "./routes";
import { timeLabel, twinDetails, useAgentNavAdapter, type Chat } from "./AgentNavAdapter";
// react-dom/client reads `window` once when it loads, so it loads after the DOM above exists
const { act, cleanup, render } = await import("@testing-library/react");

// the real sheets, so the computed styles are the ones the sidebar ships with
// happy-dom resolves neither light-dark() nor color-mix(), and drops a declaration that reads such a token: pin each
// light-dark() token to its light side, and the selected fill to its light value (12% of #0A0A0A)
const sheets = ["tokens.css", "style.css", "surface/surface.css", "shell.css"].map((file) => readFileSync(join(import.meta.dir, "..", file), "utf8"));
const lightSide = [...sheets[0]!.matchAll(/(--g1-[\w-]+):\s*light-dark\((#[0-9A-Fa-f]{6}),/g)].map((m) => `${m[1]}: ${m[2]};`).join(" ");
const style = document.createElement("style");
style.textContent = [...sheets, `:root { ${lightSide} --g1-selected: rgba(10, 10, 10, 0.12); }`].join("\n");
document.head.append(style);
// happy-dom reports an unset value as "" and a cleared fill as either spelling of transparent
const px = (value: string) => value || "0px";
const fill = (value: string) => !value || value === "rgba(0, 0, 0, 0)" ? "transparent" : value;

afterEach(() => { cleanup(); (window as unknown as { happyDOM: { settings: { fetch: { interceptor: unknown } } } }).happyDOM.settings.fetch.interceptor = null; });

// pin the clock to midday, so fixtures hours old stay on "today" whatever time the suite runs (bun tests run in UTC)
setSystemTime(new Date("2026-11-25T12:00:00Z"));
// the sheets and the pinned clock are this file's alone: later files in the same run get neither
afterAll(() => { style.remove(); setSystemTime(); });

const hour = 3_600_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const twin = "Make a page that tracks my reading list";
const chat = (id: string, title: string, page: string, age: number): Chat => ({
  session_id: id, purpose: "chat", page_id: page.toLowerCase(), page_route: `/${page.toLowerCase()}`, page_title: page, title, message_sent: true,
  created_at: ago(age), updated_at: ago(age), last_state: "idle", state_version: 1,
});
// synthetic: three chats with one title (two on one page), a case-only twin, and groups for today, yesterday and older
const chats = [
  chat("open", twin, "Home", 0.1 * hour),
  chat("t2", twin, "Reading", 0.6 * hour),
  chat("t3", twin, "Home", 2 * hour),
  chat("y1", "Habit log", "Habits", 26 * hour),
  chat("y2", "habit log", "Habits", 29 * hour),
  chat("old", "Draft the release notes", "Notes", 40 * 24 * hour),
];

async function mountSidebar(rows: Chat[], sessionId: string | null) {
  function Shell() {
    const nav = useAgentNavAdapter({ sessionId, waiting: 0, canWrite: false, refreshKey: 0, pageRefreshKey: 0 });
    const activity = { rows: [], latestReceipt: null, building: 0, needsYou: 0, announcement: null, stale: false, markAnnounced: () => {}, onScreen: () => {}, refresh: () => {}, dismissReceipt: () => {} };
    return createElement(AppShell, { activity, current: chatsRoute, nav, newChat: { available: false, run: () => {} }, connectionStatus: { label: "zeta connected", connected: true } }, createElement(ShellDockSlot));
  }
  (window as unknown as { happyDOM: { settings: { fetch: { interceptor: unknown } } } }).happyDOM.settings.fetch.interceptor = {
    beforeAsyncRequest: async ({ request }: { request: Request }) => new URL(request.url).pathname === "/api/chats" ? Response.json({ chats: rows, next: null, approval_count: 0 }) : Response.json({ pages: [], next: null }),
  };
  const view = render(createElement(Shell));
  const list = () => view.container.querySelector(".chat-list");
  for (let i = 0; i < 50 && list()?.getAttribute("data-list-state") !== "ready"; i++) await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
  expect(list()?.getAttribute("data-list-state")).toBe("ready");
  return view.container;
}

const rowText = (row: Element) => [...row.querySelectorAll("strong, .chat-row-twin")].map((part) => part.textContent).join(" | ");

test("date groups read as one list: a label and a 1px rule between groups, no card around each group", async () => {
  const sidebar = await mountSidebar(chats, null);
  const groups = [...sidebar.querySelectorAll(".chat-group")];
  expect(groups.map((group) => group.querySelector("h2")?.textContent)).toEqual(["today", "yesterday", expect.any(String)]);
  const look = groups.map((group, index) => {
    const css = getComputedStyle(group);
    return { index, left: px(css.borderLeftWidth), right: px(css.borderRightWidth), bottom: px(css.borderBottomWidth), top: `${px(css.borderTopWidth)} ${css.borderTopStyle || "none"}`, fill: fill(css.backgroundColor) };
  });
  expect(look).toEqual([
    { index: 0, left: "0px", right: "0px", bottom: "0px", top: "0px none", fill: "transparent" },
    { index: 1, left: "0px", right: "0px", bottom: "0px", top: "1px solid", fill: "transparent" },
    { index: 2, left: "0px", right: "0px", bottom: "0px", top: "1px solid", fill: "transparent" },
  ]);
});

test("chats with the same title show a second line that differs: the page, else the time and the page", async () => {
  const sidebar = await mountSidebar(chats, null);
  const rows = [...sidebar.querySelectorAll(".chat-row")];
  const twins = rows.filter((row) => row.querySelector("strong")?.textContent === twin).map(rowText);
  expect(twins).toHaveLength(3);
  expect(new Set(twins).size).toBe(3);
  // the only twin on its page shows the page; the two on "Home" lead with their time, so an ellipsis cuts the page
  expect(twins).toEqual([
    `${twin} | ${timeLabel(chats[0]!.updated_at)} · Home`,
    `${twin} | Reading`,
    `${twin} | ${timeLabel(chats[2]!.updated_at)} · Home`,
  ]);
  // titles that differ only in case are twins too: both are on "Habits" on the same weekday, so each leads with its full date and time
  const habits = rows.filter((row) => row.querySelector("strong")?.textContent?.toLowerCase() === "habit log").map(rowText);
  const fullTime = new Intl.DateTimeFormat([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  expect(habits).toEqual([`Habit log | ${fullTime.format(new Date(chats[3]!.updated_at))} · Habits`, `habit log | ${fullTime.format(new Date(chats[4]!.updated_at))} · Habits`]);
  expect(new Set(habits.map((text) => text.split(" | ")[1])).size).toBe(2);
  // a title with no twin keeps one line
  expect(rows.filter((row) => row.querySelector("strong")?.textContent === "Draft the release notes").map(rowText)).toEqual(["Draft the release notes"]);
});

test("many twins on one page in the same minute still each show a second line", async () => {
  const same = Array.from({ length: 4 }, (_, index) => ({ ...chat(`same-${index}`, twin, "Home", hour), updated_at: chats[0]!.updated_at }));
  const sidebar = await mountSidebar(same, null);
  const lines = [...sidebar.querySelectorAll(".chat-row")].map((row) => row.querySelector(".chat-row-twin")?.textContent);
  expect(lines).toHaveLength(4);
  expect(lines.every((line) => line?.endsWith(" · Home"))).toBe(true);
});

test("the twin line spans the whole row under the title", async () => {
  const sidebar = await mountSidebar(chats, null);
  const line = sidebar.querySelector(".chat-row-twin")!;
  expect({ parent: line.parentElement?.className.includes("chat-row"), after: line.previousElementSibling?.tagName, column: getComputedStyle(line).gridColumn }).toEqual({ parent: true, after: "STRONG", column: "1 / -1" });
});

test("telling twins apart reads each chat a bounded number of times, not once per pair", () => {
  // 120 untitled chats on one page in one minute: every step ties until the last one
  let reads = 0;
  const stamp = ago(hour);
  const many = Array.from({ length: 120 }, (_, index) => {
    const row = { ...chat(`u-${index}`, "", "Home", hour), title: null, message_sent: true };
    return Object.defineProperty(row, "updated_at", { get: () => { reads++; return stamp; } }) as Chat;
  });
  const details = twinDetails(many);
  expect(details.size).toBe(120);
  // two dated steps, one read each per chat; a pairwise scan reads about 120 * 120 times per step
  expect(reads).toBeLessThanOrEqual(2 * many.length);
});

test("an open chat is the one selection: its row is filled and the Chats place is not", async () => {
  const sidebar = await mountSidebar(chats, "open");
  const place = sidebar.querySelector('.place-link[aria-current="page"]')!;
  const current = sidebar.querySelector(".chat-row.current")!;
  expect(current.getAttribute("data-chat-id")).toBe("open");
  expect(fill(getComputedStyle(current).backgroundColor)).not.toBe("transparent");
  expect({ place: place.getAttribute("aria-label"), fill: fill(getComputedStyle(place).backgroundColor) }).toEqual({ place: "chats", fill: "transparent" });
});

test("with no chat open the Chats place keeps its fill", async () => {
  const sidebar = await mountSidebar(chats, null);
  expect(sidebar.querySelector(".chat-row.current")).toBeNull();
  expect(fill(getComputedStyle(sidebar.querySelector('.place-link[aria-current="page"]')!).backgroundColor)).not.toBe("transparent");
});

test("an empty list shows no group and no row", async () => {
  const sidebar = await mountSidebar([], null);
  expect({ groups: sidebar.querySelectorAll(".chat-group").length, rows: sidebar.querySelectorAll(".chat-row").length }).toEqual({ groups: 0, rows: 0 });
});
