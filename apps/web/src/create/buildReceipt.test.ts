import "../test-dom";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createElement } from "react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AppShell } from "../AppShell";
import { useAgentNavAdapter, type Chat } from "../surface/AgentNavAdapter";
import { ShellDockSlot } from "../surface/ModuleState";
import { chatsRoute } from "../surface/routes";
import { Button } from "../surface/Button";
const { cleanup, render } = await import("@testing-library/react");

// the app's real sheets, so these read the cascade the browser applies (happy-dom resolves media queries and var())
const sheets = ["tokens.css", "style.css", "create/create.css"];
const happyDOM = (window as unknown as { happyDOM: { setViewport(size: { width: number; height: number }): void; settings: { fetch: { interceptor: unknown } } } }).happyDOM;
const viewport = { width: innerWidth, height: innerHeight };
let styles: HTMLStyleElement[] = [];
beforeEach(() => {
  styles = sheets.map((file) => {
    const style = document.createElement("style");
    style.textContent = readFileSync(join(import.meta.dir, "..", file), "utf8");
    document.head.append(style);
    return style;
  });
  // plain colors for the tokens: happy-dom does not resolve light-dark()
  document.documentElement.style.cssText = "--g1-primary: rgb(1, 2, 3); --g1-primary-text: rgb(4, 5, 6); --g1-border: rgb(7, 8, 9); --g1-control-border: rgb(10, 11, 12)";
  happyDOM.settings.fetch.interceptor = { beforeAsyncRequest: async () => Response.json({ chats: [], next: null, approval_count: 0 }) };
});
afterEach(() => {
  cleanup();
  styles.forEach((style) => style.remove());
  document.documentElement.style.cssText = "";
  happyDOM.settings.fetch.interceptor = null;
  happyDOM.setViewport(viewport);
});

const chat: Chat = { session_id: "reading-build", purpose: "page_build", page_id: "home", page_route: "/", page_title: "home", title: "create page reading-list that tracks books with statuses", last_state: "idle", created_at: "2030-01-01", updated_at: "2030-01-01" };

function mountReceipt() {
  function Shell() {
    const nav = useAgentNavAdapter({ sessionId: null, waiting: 0, canWrite: false, refreshKey: 0, pageRefreshKey: 0 });
    const activity = { rows: [], latestReceipt: { chat, route: "/reading-list", turn: "t1", done: 1 }, building: 0, needsYou: 0, announcement: null, markAnnounced: () => {}, refresh: () => {}, dismissReceipt: () => {} };
    return createElement(AppShell, { activity, current: chatsRoute, nav, newChat: { available: false, run: () => {} }, connectionStatus: { label: "zeta connected", connected: true } }, createElement(ShellDockSlot));
  }
  const { container } = render(createElement(Shell));
  const style = (selector: string) => getComputedStyle(container.querySelector(selector)!);
  // happy-dom keeps the gap shorthand as written: "row" or "row column"
  const gaps = (value: CSSStyleDeclaration) => { const [row = "", column = row] = value.gap.split(" "); return { row: Number.parseFloat(row), column: Number.parseFloat(column) }; };
  return { style, gaps, px: (value: string) => Number.parseFloat(value) };
}

for (const size of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test(`at ${size.width} the build receipt is one bordered message with a primary and a secondary action`, () => {
    happyDOM.setViewport(size);
    const { style, gaps, px } = mountReceipt();
    const receipt = style(".build-receipt");
    // a firm box: 1 px border, 4 px radius, room inside
    expect([receipt.borderTopWidth, receipt.borderTopStyle, receipt.borderTopColor, receipt.borderTopLeftRadius]).toEqual(["1px", "solid", "rgb(7, 8, 9)", "4px"]);
    expect(Math.min(px(receipt.paddingTop), px(receipt.paddingLeft)), "receipt padding").toBeGreaterThanOrEqual(8);
    // message, open page and dismiss are flex items with a gap, so "is ready" never runs into "open page"
    expect([receipt.display, receipt.flexWrap]).toEqual(["flex", "wrap"]);
    expect(gaps(receipt).column, "gap between message and actions").toBeGreaterThanOrEqual(8);
    expect(gaps(receipt).row, "gap when the actions wrap under the message").toBeGreaterThanOrEqual(8);
    const open = style(".build-receipt .build-open");
    expect([open.backgroundColor, open.color, open.textDecoration], "open page is the primary button").toEqual(["rgb(1, 2, 3)", "rgb(4, 5, 6)", "none"]);
    const dismiss = style(".build-receipt button");
    expect([dismiss.borderTopWidth, dismiss.borderTopColor], "dismiss is the secondary button: one control hairline").toEqual(["1px", "rgb(10, 11, 12)"]);
    expect(px(open.minHeight), "open page is as tall as dismiss").toBe(px(dismiss.minHeight));
    // the actions are the Button primitive: each reads exactly like a primary and a secondary <Button> under the same sheets
    const twins = render(createElement("div", null, createElement(Button, { variant: "primary", id: "twin-primary" }, "x"), createElement(Button, { id: "twin-secondary" }, "y")));
    const look = (value: CSSStyleDeclaration) => [value.backgroundColor, value.color, value.borderTopColor, value.borderTopWidth, value.borderTopLeftRadius, value.minHeight, value.paddingLeft];
    expect({ open: look(open), dismiss: look(dismiss) }).toEqual({ open: look(getComputedStyle(twins.container.querySelector("#twin-primary")!)),
      dismiss: look(getComputedStyle(twins.container.querySelector("#twin-secondary")!)) });
    // the dock stacks a running build's status (at 390) above the receipt, with a gap, off the pane edge
    const dock = style(".build-dock");
    expect(dock.display).toBe("grid");
    expect(gaps(dock).row, "gap between status and receipt").toBeGreaterThanOrEqual(8);
    expect(px(dock.paddingLeft), "the dock keeps off the pane edge").toBeGreaterThanOrEqual(8);
  });
}
