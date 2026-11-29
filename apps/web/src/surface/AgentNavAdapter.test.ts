import "../test-dom";
import { afterAll, afterEach, expect, setSystemTime, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { AppShell } from "../AppShell";
import { ShellDockSlot } from "./ModuleState";
import { chatsRoute } from "./routes";
import { twinDetails, useAgentNavAdapter, type Chat } from "./AgentNavAdapter";
// react-dom/client reads `window` once when it loads, so it loads after the DOM above exists
const { act, cleanup, fireEvent, render } = await import("@testing-library/react");

// the real sheets, so the computed styles are the ones the sidebar ships with
// happy-dom resolves neither light-dark() nor color-mix(), and drops a declaration that reads such a token: pin each
// light-dark() token to its light side, the selected fill to its light value (12% of #0A0A0A), the control border
// to its light value (53% of #0A0A0A over #FFFFFF, as chromium computes it), and the group border likewise (32%)
const sheets = ["tokens.css", "style.css", "surface/surface.css", "shell.css"].map((file) => readFileSync(join(import.meta.dir, "..", file), "utf8"));
const lightSide = [...sheets[0]!.matchAll(/(--g1-[\w-]+):\s*light-dark\((#[0-9A-Fa-f]{6}),/g)].map((m) => `${m[1]}: ${m[2]};`).join(" ");
const style = document.createElement("style");
// happy-dom drops a media query list, so the drawer query keeps only its width half (the 390 tests). it has no scroll-state
// queries either, so it would take the Safari/Firefox fallback: an unmatched width query stands in for that block, so the sheet
// here is chromium's; one test below adds the fallback back
const noScrollState = "@supports not (container-type: scroll-state)";
style.textContent = [...sheets.map((sheet) => sheet.replaceAll("@media (max-width: 760px), (max-height: 500px)", "@media (max-width: 760px)").replaceAll(noScrollState, "@media (min-width: 100000px)")), `:root { ${lightSide} --g1-selected: rgba(10, 10, 10, 0.12); --g1-control-border: rgb(125, 125, 125); --g1-border-group: rgb(177, 177, 177); }`].join("\n");
document.head.append(style);
// happy-dom reports an unset value as "" and a cleared fill as either spelling of transparent
const px = (value: string) => value || "0px";
const fill = (value: string) => !value || value === "rgba(0, 0, 0, 0)" ? "transparent" : value;

afterEach(() => { cleanup(); (window as unknown as { happyDOM: { settings: { fetch: { interceptor: unknown } } } }).happyDOM.settings.fetch.interceptor = null; });

// pin the clock to local midday (Wednesday), so fixtures hours old stay on "today" in every time zone
setSystemTime(new Date(2026, 10, 25, 12));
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

async function mountSidebar(rows: Chat[], sessionId: string | null, canWrite = false) {
  function Shell() {
    const nav = useAgentNavAdapter({ sessionId, waiting: 0, canWrite, onRenameChat: () => {}, refreshKey: 0, pageRefreshKey: 0 });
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

// the expected times are spelled here with the locale's own formatters, not with the component's helpers
const clock = new Intl.DateTimeFormat([], { hour: "numeric", minute: "2-digit" });
const weekday = new Intl.DateTimeFormat([], { weekday: "short" });
const weekdayAt = new Intl.DateTimeFormat([], { weekday: "short", hour: "numeric", minute: "2-digit" });
// a day in a month group reads "Tue 13", then "Tue 13, 9:30 AM"
const dayInMonth = { format: (date: Date) => `${weekday.format(date)} ${date.getDate()}` } as Intl.DateTimeFormat;
const dayInMonthAt = { format: (date: Date) => `${dayInMonth.format(date)}, ${clock.format(date)}` } as Intl.DateTimeFormat;
const local = (...parts: [number, number, number, number]) => new Date(2026, ...parts);
const at = (id: string, title: string, made: Date, updated = made): Chat => ({ ...chat(id, title, "Home", 0), created_at: made.toISOString(), updated_at: updated.toISOString() });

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
  // the rule is the quieter group border (about 2:1), not the control border of the frame
  expect(groups.slice(1).map((group) => getComputedStyle(group).borderTopColor)).toEqual(["rgb(177, 177, 177)", "rgb(177, 177, 177)"]);
});

test("without scroll-state queries (Safari, Firefox) every date label carries the plain group rule under it, and no rule sits above a group", async () => {
  const shell = sheets[3]!;
  const start = shell.indexOf(noScrollState);
  const fallback = document.createElement("style");
  // the block as written (none: no fallback); happy-dom, like those engines, has no scroll-state, so it applies it
  fallback.textContent = start < 0 ? "" : shell.slice(start, shell.indexOf("\n}", start) + 2);
  document.head.append(fallback);
  try {
    const sidebar = await mountSidebar(chats, null);
    const groups = [...sidebar.querySelectorAll(".chat-group")];
    const label = (group: Element) => { const css = getComputedStyle(group.querySelector("h2")!); return `${px(css.borderBottomWidth)} ${css.borderBottomStyle} ${css.borderBottomColor}`; };
    expect({ labels: groups.map(label), above: groups.map((group) => px(getComputedStyle(group).borderTopWidth)) })
      .toEqual({ labels: Array(3).fill("1px solid rgb(177, 177, 177)"), above: ["0px", "0px", "0px"] });
  } finally {
    fallback.remove();
  }
});

test("the sidebar's structural edges are its strongest lines: its edge and the search box at rest use the control border", async () => {
  const sidebar = await mountSidebar(chats, null);
  const edge = (node: Element, side: "Right" | "Top") => { const css = getComputedStyle(node); return `${px(css[`border${side}Width`])} ${css[`border${side}Style`] || "none"} ${css[`border${side}Color`]}`; };
  expect({ edge: edge(sidebar.querySelector(".sidebar")!, "Right"), search: edge(sidebar.querySelector(".surface-search .chat-search")!, "Top") })
    .toEqual({ edge: "1px solid rgb(125, 125, 125)", search: "1px solid rgb(125, 125, 125)" });
});

test("chats with the same title show a second line that differs: the page, else the time and the page", async () => {
  const sidebar = await mountSidebar(chats, null);
  const rows = [...sidebar.querySelectorAll(".chat-row")];
  const twins = rows.filter((row) => row.querySelector("strong")?.textContent === twin).map(rowText);
  expect(twins).toHaveLength(3);
  expect(new Set(twins).size).toBe(3);
  // the only twin on its page shows the page; the two on "Home" lead with their time, so an ellipsis cuts the page
  expect(twins).toEqual([
    `${twin} | ${clock.format(new Date(chats[0]!.updated_at))} · Home`,
    `${twin} | Reading`,
    `${twin} | ${clock.format(new Date(chats[2]!.updated_at))} · Home`,
  ]);
  // titles that differ only in case are twins too: both are on "Habits" in "yesterday", so each leads with its time only
  const habits = rows.filter((row) => row.querySelector("strong")?.textContent?.toLowerCase() === "habit log").map(rowText);
  expect(habits).toEqual([`Habit log | ${clock.format(new Date(chats[3]!.updated_at))} · Habits`, `habit log | ${clock.format(new Date(chats[4]!.updated_at))} · Habits`]);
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

test("inside a dated group a twin's second line says only what the group label does not", async () => {
  const rows = [
    at("d1", "Plan today", local(10, 25, 10, 45)), at("d2", "Plan today", local(10, 25, 9, 30)),
    at("y1", "Plan yesterday", local(10, 24, 17, 15)), at("y2", "Plan yesterday", local(10, 24, 8, 0)),
    // two on one weekday: the weekday ties, so those two add their time
    at("w1", "Plan week", local(10, 23, 9, 0)), at("w2", "Plan week", local(10, 22, 15, 0)), at("w3", "Plan week", local(10, 22, 9, 0)),
    at("m1", "Plan month", local(9, 14, 9, 0)), at("m2", "Plan month", local(9, 13, 9, 0)),
  ];
  const sidebar = await mountSidebar(rows, null);
  const lines = Object.fromEntries([...sidebar.querySelectorAll(".chat-row")].map((row) => [row.getAttribute("data-chat-id"), row.querySelector(".chat-row-twin")?.textContent]));
  const when = (format: Intl.DateTimeFormat, id: string) => `${format.format(new Date(rows.find((row) => row.session_id === id)!.updated_at))} · Home`;
  expect(lines).toEqual({
    d1: when(clock, "d1"), d2: when(clock, "d2"),
    y1: when(clock, "y1"), y2: when(clock, "y2"),
    w1: when(weekday, "w1"), w2: when(weekdayAt, "w2"), w3: when(weekdayAt, "w3"),
    m1: when(dayInMonth, "m1"), m2: when(dayInMonth, "m2"),
  });
});

test("twins that still read the same inside one group say which of them they are, numbered in the order the list shows them", async () => {
  // three of one title on one page updated in one minute, in each kind of group; listed a, b, c but made in the order b, c, a
  const kinds = { today: local(10, 25, 9, 30), yesterday: local(10, 24, 9, 30), week: local(10, 22, 9, 30), month: local(9, 13, 9, 30) };
  const rows = Object.entries(kinds).flatMap(([kind, updated]) => ["a", "b", "c"].map((id, index) => at(`${kind}-${id}`, `Same ${kind}`, new Date(updated.getTime() - [1, 3, 2][index]! * hour), updated)));
  // a twin in another group with the same time is told apart by its group, so it gets no number
  rows.push(at("other-today", "Same clock", local(10, 25, 9, 30)), at("other-yesterday", "Same clock", local(10, 24, 9, 30)));
  const sidebar = await mountSidebar(rows, null);
  const lines = Object.fromEntries([...sidebar.querySelectorAll(".chat-row")].map((row) => [row.getAttribute("data-chat-id"), row.querySelector(".chat-row-twin")?.textContent]));
  const of = (format: Intl.DateTimeFormat, kind: keyof typeof kinds, order: string[]) => Object.fromEntries(order.map((id, index) => [`${kind}-${id}`, `${format.format(kinds[kind])} · ${index + 1} of 3 · Home`]));
  // read top to bottom, the numbers count up
  const listed = [...sidebar.querySelectorAll(".chat-row-twin")].map((line) => line.textContent?.match(/(\d) of 3/)?.[1]).filter(Boolean);
  expect(listed).toEqual(["1", "2", "3", "1", "2", "3", "1", "2", "3", "1", "2", "3"]);
  expect(lines).toEqual({
    ...of(clock, "today", ["a", "b", "c"]), ...of(clock, "yesterday", ["a", "b", "c"]),
    ...of(weekdayAt, "week", ["a", "b", "c"]), ...of(dayInMonthAt, "month", ["a", "b", "c"]),
    "other-today": `${clock.format(kinds.today)} · Home`, "other-yesterday": `${clock.format(kinds.yesterday)} · Home`,
  });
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
  // two dated steps, one read each per chat; a pairwise scan reads about 120 * 120 times per step. same in a flat list
  for (const flat of [false, true]) {
    reads = 0;
    expect(twinDetails(many, flat).size).toBe(120);
    expect(reads).toBeLessThanOrEqual(2 * many.length);
  }
});

test("in search results, where no date group sits above a row, a twin's second line carries a date that stands alone", async () => {
  // the review's probe: one title on one page at 9:30 AM today, yesterday, Oct 19 and Jan 19. more ties under a second title
  const rows = [
    at("today", "hi", local(10, 25, 9, 30)), at("yesterday", "hi", local(10, 24, 9, 30)), at("oct", "hi", local(9, 19, 9, 30)), at("jan", "hi", local(0, 19, 9, 30)),
    at("last-year", "hi again", new Date(2025, 0, 19, 9, 30)), at("morning", "hi again", local(10, 24, 9, 30)), at("evening", "hi again", local(10, 24, 17, 15)),
    // listed a, b; made in the order b, a
    at("same-a", "hi again", new Date(2026, 9, 19, 8), local(9, 19, 9, 30)), at("same-b", "hi again", new Date(2026, 9, 19, 7), local(9, 19, 9, 30)),
  ];
  const sidebar = await mountSidebar(rows, null);
  fireEvent.change(sidebar.querySelector<HTMLInputElement>(".chat-search input")!, { target: { value: "hi" } });
  const head = () => sidebar.querySelector(".chat-group h2")?.textContent;
  for (let i = 0; i < 100 && head() !== `${rows.length} results`; i++) await act(() => new Promise((resolve) => setTimeout(resolve, 10)));
  expect(head()).toBe(`${rows.length} results`);
  // the results come from all chats, not only recent ones: the section head says so
  expect(sidebar.querySelector(".chat-list > .list-head")?.textContent).toBe("results");
  const lines = Object.fromEntries([...sidebar.querySelectorAll(".chat-row")].map((row) => [row.getAttribute("data-chat-id"), row.querySelector(".chat-row-twin")?.textContent]));
  const day = new Intl.DateTimeFormat([], { month: "short", day: "numeric" });
  const dayAt = { format: (date: Date) => `${day.format(date)}, ${clock.format(date)}` } as Intl.DateTimeFormat;
  const year = new Intl.DateTimeFormat([], { month: "short", day: "numeric", year: "numeric" });
  const when = (format: Intl.DateTimeFormat, id: string, tail = "") => `${format.format(new Date(rows.find((row) => row.session_id === id)!.updated_at))}${tail} · Home`;
  expect(lines).toEqual({
    today: when(day, "today"), yesterday: when(day, "yesterday"), oct: when(day, "oct"), jan: when(day, "jan"),
    "last-year": when(year, "last-year"), morning: when(dayAt, "morning"), evening: when(dayAt, "evening"),
    "same-a": when(dayAt, "same-a", " · 1 of 2"), "same-b": when(dayAt, "same-b", " · 2 of 2"),
  });
});

test("the day after clocks spring forward, yesterday's chats sit under yesterday, not today", async () => {
  // the first day of 2026 that follows a 23-hour local day; a zone with no such day checks an ordinary day
  const days = Array.from({ length: 365 }, (_, index) => new Date(2026, 0, 2 + index, 12));
  const after = days.find((noon) => new Date(noon.getFullYear(), noon.getMonth(), noon.getDate()).getTime() - new Date(noon.getFullYear(), noon.getMonth(), noon.getDate() - 1).getTime() === 23 * hour) ?? new Date(2026, 2, 9, 12);
  setSystemTime(after);
  try {
    const sidebar = await mountSidebar([at("before", "Before the change", new Date(after.getFullYear(), after.getMonth(), after.getDate() - 1, 12))], null);
    expect([...sidebar.querySelectorAll(".chat-group")].map((group) => `${group.querySelector("h2")?.textContent}: ${group.querySelectorAll(".chat-row").length}`)).toEqual(["yesterday: 1"]);
  } finally {
    setSystemTime(new Date(2026, 10, 25, 12));
  }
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

test("the open chat's row carries the selected bar on its start edge, so a hovered row next to it stays apart", async () => {
  const sidebar = await mountSidebar(chats, "open");
  const edge = (row: Element) => { const css = getComputedStyle(row); return `${px(css.borderLeftWidth)} ${css.borderLeftStyle || "none"} ${css.borderLeftColor || ""}`.trim(); };
  const [current, next] = [sidebar.querySelector(".chat-row.current")!, sidebar.querySelector('.chat-row[data-chat-id="t2"]')!];
  // the bar takes its width out of the start padding, so the title does not move when a row is selected
  expect({ current: edge(current), next: edge(next), padding: getComputedStyle(current).paddingLeft }).toEqual({ current: "2px solid #0A0A0A", next: "0px none", padding: "calc(8px - 2px)" });
});

test("a running open chat shows one bar in one color: its state color takes the whole selected bar", async () => {
  const sidebar = await mountSidebar(chats.map((row) => row.session_id === "open" ? { ...row, last_state: "running" as const } : row), "open");
  const current = getComputedStyle(sidebar.querySelector(".chat-row.current")!);
  // --g1-ok, light side (happy-dom computes no ::before, so the rail's `content: none` is checked in chromium: see the PR)
  expect(`${current.borderLeftWidth} ${current.borderLeftStyle} ${current.borderLeftColor}`).toBe("2px solid #147638");
});

test("renaming the open chat: the field starts after the selected bar, not over it", async () => {
  const sidebar = await mountSidebar(chats, "open", true);
  const row = sidebar.querySelector<HTMLElement>(".chat-row.current")!;
  await act(async () => { row.dispatchEvent(new KeyboardEvent("keydown", { key: "F2", bubbles: true })); });
  const field = sidebar.querySelector<HTMLElement>(".chat-row.current .chat-row-edit")!;
  // the row's start padding is the inset less the bar, so a field pulled back by the inset less the bar ends at the bar
  expect({ padding: getComputedStyle(field.parentElement!).paddingLeft, margin: getComputedStyle(field).marginLeft }).toEqual({ padding: "calc(8px - 2px)", margin: "calc(2px - 8px)" });
});

test("at 1440 one-line and two-line rows share one 4px vertical padding, so twin rows are not tighter than the rest", async () => {
  const sidebar = await mountSidebar(chats, null);
  const pad = (id: string) => { const css = getComputedStyle(sidebar.querySelector(`.chat-row[data-chat-id="${id}"]`)!); return `${css.paddingTop} ${css.paddingBottom}`; };
  expect({ single: pad("old"), twin: pad("t2") }).toEqual({ single: "4px 4px", twin: "4px 4px" });
});

test("the Recent chats head reads as the section and the date labels as its groups", async () => {
  const sidebar = await mountSidebar(chats, null);
  const look = (node: Element) => { const css = getComputedStyle(node); return { weight: css.fontWeight, color: css.color }; };
  expect({ head: look(sidebar.querySelector(".chat-list > .list-head")!), label: look(sidebar.querySelector(".chat-group h2")!) }).toEqual({ head: { weight: "600", color: "#0A0A0A" }, label: { weight: "400", color: "#696969" } });
});

test("ArrowDown or ArrowUp on the list itself lands on the open chat's row", async () => {
  const sidebar = await mountSidebar(chats, "y1");
  const list = sidebar.querySelector<HTMLElement>(".chat-list")!;
  for (const key of ["ArrowDown", "ArrowUp"]) {
    list.focus();
    await act(async () => { list.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })); });
    expect({ key, focused: document.activeElement?.getAttribute("data-chat-id") }).toEqual({ key, focused: "y1" });
  }
  // with no chat open they still start at the first and last row
  cleanup();
  const plain = (await mountSidebar(chats, null)).querySelector<HTMLElement>(".chat-list")!;
  plain.focus();
  await act(async () => { plain.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })); });
  expect(document.activeElement?.getAttribute("data-chat-id")).toBe("open");
});

const happyDOM = (window as unknown as { happyDOM: { setViewport(size: { width: number; height: number }): void } }).happyDOM;
const wide = { width: innerWidth, height: innerHeight };

test("at 390 the drawer opens with the open chat's row scrolled into view, one row above the bottom edge, in one step", async () => {
  happyDOM.setViewport({ width: 390, height: 844 });
  try {
    const sidebar = await mountSidebar(chats, "old");
    const box = sidebar.querySelector<HTMLElement>(".sidebar-destinations")!;
    const row = sidebar.querySelector<HTMLElement>('.chat-row[data-chat-id="old"]')!;
    // the drawer box shows 0-700; the row sits at 900-944 until the box scrolls, and ends one row (its own 44px: it is last in its
    // group) above the box's bottom after. set on the two elements, not a prototype:
    // a spy restored on HTMLElement.prototype by an earlier file leaves an own method there that hides Element.prototype
    box.getBoundingClientRect = () => DOMRect.fromRect({ x: 0, y: 0, width: 320, height: 700 });
    row.getBoundingClientRect = () => DOMRect.fromRect({ x: 0, y: 900 - box.scrollTop, width: 320, height: 44 });
    box.scrollTop = 0;
    // happy-dom does not expand surface.css's `overflow` shorthand: spell out what the 390 sheet gives these two boxes
    Object.assign(box.style, { overflowY: "auto" });
    Object.assign(sidebar.querySelector<HTMLElement>(".chat-list")!.style, { overflowY: "visible" });
    await act(async () => { sidebar.querySelector<HTMLButtonElement>(".menu-button")!.click(); });
    expect({ open: sidebar.querySelector(".app-shell")?.classList.contains("drawer-open"), scrollTop: box.scrollTop }).toEqual({ open: true, scrollTop: 288 });
  } finally {
    happyDOM.setViewport(wide);
  }
});

test("the open chat is revealed with its group's next row fully in view under it, so a twin that tells it apart shows too", async () => {
  happyDOM.setViewport({ width: 390, height: 844 });
  try {
    const sidebar = await mountSidebar([...chats, chat("old-twin", "Draft the release notes", "Notes", 40 * 24 * hour + hour)], "old");
    const box = sidebar.querySelector<HTMLElement>(".sidebar-destinations")!;
    const row = sidebar.querySelector<HTMLElement>('.chat-row[data-chat-id="old"]')!;
    const twinRow = sidebar.querySelector<HTMLElement>('.chat-row[data-chat-id="old-twin"]')!;
    expect(row.nextElementSibling).toBe(twinRow);
    // the box shows 0-700; the open row sits at 900-944 and its two-line twin at 944-1002 until the box scrolls
    box.getBoundingClientRect = () => DOMRect.fromRect({ x: 0, y: 0, width: 320, height: 700 });
    row.getBoundingClientRect = () => DOMRect.fromRect({ x: 0, y: 900 - box.scrollTop, width: 320, height: 44 });
    twinRow.getBoundingClientRect = () => DOMRect.fromRect({ x: 0, y: 944 - box.scrollTop, width: 320, height: 58 });
    box.scrollTop = 0;
    Object.assign(box.style, { overflowY: "auto" });
    Object.assign(sidebar.querySelector<HTMLElement>(".chat-list")!.style, { overflowY: "visible" });
    await act(async () => { sidebar.querySelector<HTMLButtonElement>(".menu-button")!.click(); });
    // the twin ends on the box's bottom edge: 1002 - 700
    expect({ scrollTop: box.scrollTop, twinBottom: twinRow.getBoundingClientRect().bottom }).toEqual({ scrollTop: 302, twinBottom: 700 });
  } finally {
    happyDOM.setViewport(wide);
  }
});

test("at 390 one-line and two-line rows share one vertical padding, so the drawer list keeps one rhythm", async () => {
  happyDOM.setViewport({ width: 390, height: 844 });
  try {
    const sidebar = await mountSidebar(chats, null);
    const pad = (id: string) => { const css = getComputedStyle(sidebar.querySelector(`.chat-row[data-chat-id="${id}"]`)!); return `${css.paddingTop} ${css.paddingBottom}`; };
    expect({ single: pad("old"), twin: pad("t2") }).toEqual({ single: "12px 12px", twin: "12px 12px" });
  } finally {
    happyDOM.setViewport(wide);
  }
});
