import "../test-dom";
// @ts-expect-error Bun supplies this module at test time; the web project does not install Bun types.
import { afterEach, expect, test } from "bun:test";
import { BrowserSettings } from "../settings/BrowserSettings";
import { resetSettings, SETTINGS_KEY } from "../settings";
import * as views from "../mcp/McpViews";
import type { McpRow } from "../mcp/mcpReads";
import { Tabs } from "./Tabs";
const { act, cleanup, fireEvent, render, within } = await import("@testing-library/react");

afterEach(() => { cleanup(); resetSettings(); history.replaceState(null, "", "/"); });

const stored = () => JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "{}") as Record<string, unknown>;

// an option choice is a radio group: one Tab stop on the chosen option, arrow keys move and choose, Home and End jump
test("settings choices are radio groups that arrow keys move through", async () => {
  const ui = render(<BrowserSettings canWrite />);
  const group = ui.getByRole("radiogroup", { name: "UI font", hidden: true });
  const radios = within(group).getAllByRole("radio", { hidden: true });
  expect(radios.map((radio) => [radio.textContent, radio.getAttribute("aria-checked"), radio.tabIndex])).toEqual([
    ["Geist", "true", 0], ["System", "false", -1], ["JetBrains Mono", "false", -1], ["IBM Plex Sans", "false", -1], ["Inter", "false", -1]]);
  radios[0]!.focus();
  await act(async () => { fireEvent.keyDown(radios[0]!, { key: "ArrowRight" }); });
  expect([document.activeElement?.textContent, radios[1]!.getAttribute("aria-checked"), radios[1]!.tabIndex, stored().uiFont]).toEqual(["System", "true", 0, "system"]);
  await act(async () => { fireEvent.keyDown(radios[1]!, { key: "ArrowLeft" }); });
  await act(async () => { fireEvent.keyDown(radios[0]!, { key: "ArrowLeft" }); });
  // past the first option the arrow wraps to the last
  expect([document.activeElement?.textContent, stored().uiFont]).toEqual(["Inter", "inter"]);
  await act(async () => { fireEvent.keyDown(radios[4]!, { key: "Home" }); });
  expect([document.activeElement?.textContent, stored().uiFont]).toEqual(["Geist", "geist"]);
  // the theme choice is the same kind of control, with its swatch inside the option
  const theme = ui.getByRole("radiogroup", { name: "theme", hidden: true });
  expect(within(theme).getAllByRole("radio", { hidden: true }).map((radio) => radio.textContent)).toEqual(["System", "Light", "Dark"]);
});

const row = { name: "user", scope: "user", enabled: true, trusted: true, status: "configured", auth: "none", toolCount: null,
  config: { transport: "stdio", command: "<redacted>" } } as unknown as McpRow;
const snapshot = { effective: { rows: [row], revision: "a" }, user: { rows: [row], revision: "a" }, project: { rows: [], revision: "a" } };

// a view switch is a set of links: the address holds the view, so a reload or a shared link opens the same tab
test("connection scope tabs are links whose address names the scope, and a server named user is still a detail", () => {
  const ui = render(<views.ConnectionList snapshot={snapshot as never} scope="user" activeScope={{ current: null }} row={row} detailOpen={false}
    offline={false} shadows={() => null} go={() => {}} failure={() => null} />);
  const tabs = within(ui.getByRole("navigation", { name: "connection scope" })).getAllByRole("link");
  expect(tabs.map((tab) => [tab.textContent?.trim(), tab.getAttribute("href"), tab.getAttribute("aria-current")])).toEqual([
    ["Effective", "/settings/connections", null], ["User", "/settings/connections/user", "page"], ["Project", "/settings/connections/project", null]]);
  // the list address names its scope; a detail is always /settings/connections/<scope>/<name>, so "user" as a name never reads as a scope
  expect(["/settings/connections", "/settings/connections/", "/settings/connections/user", "/settings/connections/project/", "/settings/connections/user/user", "/settings/connections/project/user", "/settings/connections/other"]
    .map((path) => views.scopeOf(path))).toEqual(["effective", "effective", "user", "project", null, null, null]);
  expect(ui.getByRole("link", { name: /^user/ }).getAttribute("href")).toBe("/settings/connections/user/user");
});

// the app's real sheets in bundle order (tabs.css loads before the module sheets). happy-dom does not resolve light-dark() and
// has no pointer state, so the colours are plain values, `:hover` becomes `[data-hover]`, and `touch` turns off the
// fine-pointer hover block the way a phone does. it also skips `color: inherit`, so that keyword becomes a marker colour that a
// module rule shows only if it wins
const tokensPlain = "* { --g1-fg: rgb(10, 10, 10); --g1-muted: rgb(105, 105, 105); --g1-selected: rgb(1, 1, 1); --g1-hover: rgb(2, 2, 2); }";
async function withSheets<T>(files: string[], touch: boolean, run: () => T): Promise<T> {
  const { readFileSync } = await import("node:fs");
  const text = files.map((file) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8")).join("\n").replaceAll(":hover", "[data-hover]")
    .replaceAll("color: inherit", "color: rgb(77, 77, 77)");
  const style = document.head.appendChild(Object.assign(document.createElement("style"), {
    textContent: `${touch ? text.replaceAll("@media (hover: hover) and (pointer: fine)", "@media (min-width: 100000px)") : text}\n${tokensPlain}` }));
  try { return run(); } finally { style.remove(); }
}
const fillOf = (node: Element) => { const value = getComputedStyle(node).backgroundColor; return !value || value === "rgba(0, 0, 0, 0)" ? "transparent" : value; };
const hovered = <T,>(node: Element, read: () => T) => { node.setAttribute("data-hover", ""); try { return read(); } finally { node.removeAttribute("data-hover"); } };

// the chosen option keeps the selected fill under the pointer; an unchosen one takes the hover fill only where a fine pointer
// can hover, so a tapped option on a phone never keeps a sticky hover fill
test("a settings choice keeps its selected fill on hover, and only a fine pointer gives an unchosen option the hover fill", async () => {
  const ui = render(<BrowserSettings canWrite />);
  const groups = ["theme", "UI font"].map((name) => within(ui.getByRole("radiogroup", { name, hidden: true })).getAllByRole("radio", { hidden: true }));
  const look = (touch: boolean) => withSheets(["tokens.css", "style.css", "surface/tabs.css", "settings/browser-settings.css"], touch, () => groups.map((radios) => {
    const chosen = radios.find((radio) => radio.getAttribute("aria-checked") === "true")!;
    const other = radios.find((radio) => radio.getAttribute("aria-checked") === "false")!;
    return { rest: fillOf(chosen), chosen: hovered(chosen, () => fillOf(chosen)), other: hovered(other, () => fillOf(other)) };
  }));
  expect(await look(false)).toEqual(Array(2).fill({ rest: "rgb(1, 1, 1)", chosen: "rgb(1, 1, 1)", other: "rgb(2, 2, 2)" }));
  expect(await look(true)).toEqual(Array(2).fill({ rest: "rgb(1, 1, 1)", chosen: "rgb(1, 1, 1)", other: "transparent" }));
});

// Library, Connections and Projects wrap the same Tabs in their own module rules; none of those rules may change a tab
test("view tabs compute the same padding, ink and fill in Library, Connections and Projects", async () => {
  const modules = { library: ["library", "library-bar"], connections: ["mcp-place", "mcp-list-head"], projects: ["projects", "projects-bar"] };
  const ui = render(<>{Object.entries(modules).map(([name, [outer, inner]]) => <div key={name} className={outer} data-module={name}><div className={inner}>
    <Tabs label={name} tabs={[{ path: `/${name}`, label: "Current", current: true }, { path: `/${name}/other`, label: "Other", current: false }]} />
  </div></div>)}</>);
  const looks = await withSheets(["tokens.css", "style.css", "surface/tabs.css", "library/library.css", "mcp/mcp.css", "projects/projects.css"], false, () =>
    Object.keys(modules).map((name) => {
      const [current, other] = within(ui.getByRole("navigation", { name })).getAllByRole("link");
      const look = (tab: Element) => ({ padding: getComputedStyle(tab).getPropertyValue("padding-inline"), ink: getComputedStyle(tab).color, fill: fillOf(tab) });
      return { current: look(current!), other: look(other!), currentHovered: hovered(current!, () => fillOf(current!)), otherHovered: hovered(other!, () => look(other!)) };
    }));
  expect(looks).toEqual(Array(3).fill({
    current: { padding: "8px", ink: "rgb(10, 10, 10)", fill: "rgb(1, 1, 1)" }, other: { padding: "8px", ink: "rgb(105, 105, 105)", fill: "transparent" },
    currentHovered: "rgb(1, 1, 1)", otherHovered: { padding: "8px", ink: "rgb(10, 10, 10)", fill: "rgb(2, 2, 2)" } }));
});

// review U3b m4: a switch whose new tab never rendered left its focus claim set, so a later Forward to that address with focus
// on <body> moved focus onto the tab
test("a tab switch that no tab claims does not take focus on a later visit to that address", async () => {
  history.replaceState(null, "", "/fixture/a");
  const tabs = (current: string) => <Tabs label="fixture" tabs={["/fixture/a", "/fixture/b"].map((path) => ({ path, label: path, current: path === current }))} />;
  const app = render(tabs("/fixture/a"));
  try {
    await act(async () => { fireEvent.click(app.getByText("/fixture/b")); });
    expect(location.pathname).toBe("/fixture/b");
    // the module showed something else: no tab claimed the switch. then Back, and Forward with focus on <body>
    app.rerender(<p>elsewhere</p>);
    for (const path of ["/fixture/a", "/fixture/b"]) await act(async () => { history.replaceState(null, "", path); dispatchEvent(new PopStateEvent("popstate")); });
    (document.activeElement as HTMLElement | null)?.blur();
    app.rerender(tabs("/fixture/b"));
    expect(document.activeElement?.tagName).toBe("BODY");
  } finally { app.unmount(); }
});

test("a tab switch the new view claims puts focus on the new current tab after a remount", async () => {
  history.replaceState(null, "", "/fixture/a");
  const tabs = (current: string) => <Tabs label="fixture" tabs={["/fixture/a", "/fixture/b"].map((path) => ({ path, label: path, current: path === current }))} />;
  const app = render(<div key="a">{tabs("/fixture/a")}</div>);
  try {
    await act(async () => { fireEvent.click(app.getByText("/fixture/b")); });
    app.rerender(<div key="b">{tabs("/fixture/b")}</div>);
    expect(document.activeElement?.getAttribute("href")).toBe("/fixture/b");
  } finally { app.unmount(); }
});

// review U3b m1: Back or Forward claims no tab, so focus stayed on the tab the user clicked before, which is no longer current
test("Back with focus on a tab moves focus to the new current tab of that set, and leaves focus elsewhere alone", async () => {
  history.replaceState(null, "", "/fixture/a");
  const tabs = (current: string) => <><button type="button">elsewhere</button>
    <Tabs label="fixture" tabs={["/fixture/a", "/fixture/b"].map((path) => ({ path, label: path, current: path === current }))} /></>;
  const app = render(tabs("/fixture/a"));
  const pop = async (path: string) => { await act(async () => { history.replaceState(null, "", path); dispatchEvent(new PopStateEvent("popstate")); }); app.rerender(tabs(path)); };
  try {
    app.getByText("/fixture/b").focus();
    await act(async () => { fireEvent.click(app.getByText("/fixture/b")); });
    app.rerender(tabs("/fixture/b"));
    expect(document.activeElement?.getAttribute("href")).toBe("/fixture/b");
    await pop("/fixture/a");
    expect(document.activeElement?.getAttribute("href")).toBe("/fixture/a");
    app.getByText("elsewhere").focus();
    await pop("/fixture/b");
    expect(document.activeElement?.textContent).toBe("elsewhere");
  } finally { app.unmount(); }
});
