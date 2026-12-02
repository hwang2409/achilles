import { afterEach, expect, test } from "bun:test";
import { applySettings, defaultSettings, parseSettings, SETTINGS_KEY, updateSettings } from "./settingsStore";

afterEach(() => { localStorage.removeItem(SETTINGS_KEY); applySettings(defaultSettings); });

test("defaults to the dark theme and 15 px reading text", () => {
  expect(parseSettings(null)).toEqual({ v: 1, theme: "dark", size: 15, enterSends: true, vim: false, notify: false });
});

test("falls back per field for malformed browser storage", () => {
  expect(parseSettings("not json")).toEqual(defaultSettings);
  expect(parseSettings(JSON.stringify({ v: 99, theme: "not-a-theme", size: 14, unknown: "ignored" }))).toEqual({ ...defaultSettings, size: 14 });
  expect(parseSettings(JSON.stringify({ theme: "light", size: 99 }))).toEqual({ ...defaultSettings, theme: "light" });
  expect(parseSettings(JSON.stringify({ theme: "constructor", size: "__proto__" }))).toEqual(defaultSettings);
  expect(parseSettings(JSON.stringify(["light"]))).toEqual(defaultSettings);
  expect(parseSettings(JSON.stringify({ vim: "yes", enterSends: 0, notify: 1 }))).toEqual(defaultSettings);
  expect(parseSettings(JSON.stringify({ notify: true }))).toEqual({ ...defaultSettings, notify: true });
  expect(parseSettings(JSON.stringify({ vim: true, enterSends: false }))).toEqual({ ...defaultSettings, vim: true, enterSends: false });
});

test("a change is stored and painted on the root at once", () => {
  updateSettings({ theme: "system", size: 13 });
  expect(parseSettings(localStorage.getItem(SETTINGS_KEY))).toEqual({ ...defaultSettings, theme: "system", size: 13 });
  expect(document.documentElement.dataset.theme).toBe("system");
  expect(document.documentElement.style.getPropertyValue("--text-reading")).toBe("0.8125rem");
});
