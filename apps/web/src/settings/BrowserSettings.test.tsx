import "../test-dom";
// @ts-expect-error Bun supplies this module at test time; the web project does not install Bun types.
import { afterEach, expect, test } from "bun:test";
import { NewChatBrowserSettings, WorkSettings } from "./BrowserSettings";
import { getSettings, resetSettings, updateSettings } from "../settings";
const { cleanup, fireEvent, render, within } = await import("@testing-library/react");

const globals = globalThis as { Notification?: unknown };
const saved = { notification: globals.Notification, locks: Object.getOwnPropertyDescriptor(navigator, "locks") };
afterEach(() => {
  cleanup();
  resetSettings();
  globals.Notification = saved.notification;
  if (saved.locks) Object.defineProperty(navigator, "locks", saved.locks); else delete (navigator as { locks?: unknown }).locks;
});

function withPermission(permission: NotificationPermission) {
  globals.Notification = { permission, requestPermission: async () => permission };
  Object.defineProperty(navigator, "locks", { configurable: true, value: {} });
}

test("a stored 'on' whose site permission was reset shows the switch off and says why", () => {
  withPermission("default");
  updateSettings({ notify: true });
  const ui = render(<WorkSettings />);
  const toggle = ui.getByRole("switch", { name: "Notifications", hidden: true });
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  expect(toggle.parentElement?.textContent).toBe("Off: the browser has no permission now. Turn this on to ask again.");
});

test("with the permission given, the stored 'on' shows on", () => {
  withPermission("granted");
  updateSettings({ notify: true });
  const ui = render(<WorkSettings />);
  expect(ui.getByRole("switch", { name: "Notifications", hidden: true }).getAttribute("aria-checked")).toBe("true");
});

test("Ask before running tools is the inverse of the stored auto-approve default; turning it off asks first, turning it on does not", () => {
  updateSettings({ autoApproveDefault: false });
  const ui = render(<NewChatBrowserSettings canWrite forced={false} />);
  const ask = ui.getByRole("switch", { name: "Ask before running tools", hidden: true });
  expect(ask.getAttribute("aria-checked")).toBe("true");
  fireEvent.click(ask);
  // the risky direction waits for the confirm: nothing is stored yet
  expect(getSettings().autoApproveDefault).toBe(false);
  const bar = ui.getByRole("group", { name: "New chats will run tools without asking.", hidden: true });
  fireEvent.click(within(bar).getByRole("button", { name: "Run without asking", hidden: true }));
  expect(getSettings().autoApproveDefault).toBe(true);
  expect(ask.getAttribute("aria-checked")).toBe("false");
  expect(ask.parentElement?.textContent).toBe("Agents run tools without asking.");
  fireEvent.click(ask);
  expect(ui.queryByRole("group", { hidden: true })).toBeNull();
  expect(getSettings().autoApproveDefault).toBe(false);
  expect(ask.getAttribute("aria-checked")).toBe("true");
});

test("a server that always asks shows the switch on and locked, whatever this browser stored", () => {
  updateSettings({ autoApproveDefault: true });
  const ui = render(<NewChatBrowserSettings canWrite forced />);
  const ask = ui.getByRole("switch", { name: "Ask before running tools", hidden: true }) as HTMLButtonElement;
  expect([ask.getAttribute("aria-checked"), ask.disabled, ask.parentElement?.textContent]).toEqual(["true", true, "This server always asks before tools run."]);
});
