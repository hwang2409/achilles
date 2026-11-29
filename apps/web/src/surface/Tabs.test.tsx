import "../test-dom";
// @ts-expect-error Bun supplies this module at test time; the web project does not install Bun types.
import { afterEach, expect, test } from "bun:test";
import { SettingsDialog } from "../SettingsDialog";
import { resetSettings, SETTINGS_KEY } from "../settings";
import * as views from "../mcp/McpViews";
import type { McpRow } from "../mcp/mcpReads";
const { act, cleanup, fireEvent, render, within } = await import("@testing-library/react");

afterEach(() => { cleanup(); resetSettings(); history.replaceState(null, "", "/"); });

const stored = () => JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "{}") as Record<string, unknown>;

// an option choice is a radio group: one Tab stop on the chosen option, arrow keys move and choose, Home and End jump
test("settings choices are radio groups that arrow keys move through", async () => {
  const ui = render(<SettingsDialog open={false} onClose={() => {}} canWrite />);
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
    ["Effective", "/connections", null], ["User", "/connections/user", "page"], ["Project", "/connections/project", null]]);
  // the list address names its scope; a detail is always /connections/<scope>/<name>, so "user" as a name never reads as a scope
  expect(["/connections", "/connections/", "/connections/user", "/connections/project/", "/connections/user/user", "/connections/project/user", "/connections/other"]
    .map((path) => views.scopeOf(path))).toEqual(["effective", "effective", "user", "project", null, null, null]);
  expect(ui.getByRole("link", { name: /^user/ }).getAttribute("href")).toBe("/connections/user/user");
});
