import { useSyncExternalStore } from "react";

/** This browser's settings. */
export const SETTINGS_KEY = "achilles.settings";
export const themes = ["dark", "light", "system"] as const;
export type Theme = (typeof themes)[number];
export const sizes = [13, 14, 15, 16] as const;

/** `enterSends`: Enter sends a message (off: Ctrl or Command+Enter sends). `vim`: vim keys in the message box.
 * `notify`: a hidden tab notifies when a chat needs you or finishes. */
export type Settings = { v: 1; theme: Theme; size: (typeof sizes)[number]; enterSends: boolean; vim: boolean; notify: boolean };
export const defaultSettings: Settings = { v: 1, theme: "dark", size: 15, enterSends: true, vim: false, notify: false };

const includes = <T extends string | number>(values: readonly T[], value: unknown): value is T => values.includes(value as T);

export function parseSettings(value: string | null): Settings {
  let input: Record<string, unknown> = {};
  try {
    const parsed: unknown = value === null ? {} : JSON.parse(value);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) input = parsed as Record<string, unknown>;
  } catch {
    // Invalid browser storage is treated as an empty settings object.
  }
  return {
    v: 1,
    theme: includes(themes, input.theme) ? input.theme : defaultSettings.theme,
    size: includes(sizes, input.size) ? input.size : defaultSettings.size,
    enterSends: typeof input.enterSends === "boolean" ? input.enterSends : defaultSettings.enterSends,
    vim: typeof input.vim === "boolean" ? input.vim : defaultSettings.vim,
    notify: typeof input.notify === "boolean" ? input.notify : defaultSettings.notify,
  };
}

/** The theme drives `color-scheme` through `data-theme`; the size is the transcript and composer reading size. */
export function applySettings(settings: Settings) {
  const root = document.documentElement;
  root.dataset.theme = settings.theme;
  root.style.setProperty("--text-reading", `${settings.size / 16}rem`);
}

const read = () => { try { return localStorage.getItem(SETTINGS_KEY); } catch { return null; } };
let current = parseSettings(read());
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const snapshot = () => current;
function publish(next: Settings) {
  current = next;
  applySettings(current);
  listeners.forEach((listener) => listener());
}

export function updateSettings(patch: Partial<Omit<Settings, "v">>) {
  const next = parseSettings(JSON.stringify({ ...current, ...patch }));
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(next)); } catch { /* storage is optional */ }
  publish(next);
}

export const useSettings = () => useSyncExternalStore(subscribe, snapshot, snapshot);

applySettings(current);
// another tab changed a setting: follow it
window.addEventListener("storage", (event) => { if (event.key === SETTINGS_KEY) publish(parseSettings(event.newValue)); });
