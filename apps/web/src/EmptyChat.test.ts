import "./test-dom";
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import React from "react";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { EmptyChat, toolStarterText } from "./EmptyChat";
import { draftStore } from "./draftStore";
import type { Page } from "./useActiveChat";
import type { PageTool } from "./page/usePageTools";

const originalFetch = globalThis.fetch;


afterEach(cleanup);

afterAll(() => {
  globalThis.fetch = originalFetch;
});

// usePageTools and useHasWaitingChat both fetch; stub both so the generic (create-mode) starters
// render with no waiting-chat starter in the mix.
function stubFetch() {
  globalThis.fetch = ((url: string) => {
    if (String(url).includes("/tools")) return Promise.resolve(new Response(JSON.stringify({ tools: [] }), { headers: { "content-type": "application/json" } }));
    if (String(url).includes("/api/chats")) return Promise.resolve(new Response(JSON.stringify({ approval_count: 0 }), { headers: { "content-type": "application/json" } }));
    return Promise.reject(new Error(`unexpected fetch ${url}`));
  }) as typeof fetch;
}

function page(createMode: boolean): Page {
  return { id: "page-1", route: "/", title: "home", zeta_session_id: null, workspace: "default", create_mode: createMode };
}

const readingPage: Page = { id: "page-2", route: "/reading", title: "Reading list", zeta_session_id: null, workspace: "default", create_mode: false };

async function renderEmptyChat(props: {
  sessionId: string | null;
  send: (text: string, intent: { steer: boolean }, track: (id: string) => void) => Promise<void>;
  toggleCreateMode: () => Promise<void>;
  createMode?: boolean;
  page?: Page;
}) {
  stubFetch();
  const result = render(React.createElement(EmptyChat, {
    page: props.page ?? page(props.createMode ?? false),
    sessionId: props.sessionId,
    send: props.send,
    continueWaiting: async () => {},
    toggleCreateMode: props.toggleCreateMode,
    credential: `cred-${Math.random()}`,
    refreshKey: "0:0",
    canWrite: true,
  }));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  return result;
}

function tool(description: string): PageTool {
  return { name: "add_thing", description, operation: "create", collection: "things", input_schema: {}, version: 1 };
}

const textRows: [string, string, string][] = [
  ["multi-sentence: cuts at the first '. ', trailing period dropped", "Add a book to the list. It also validates ISBN.", "Add a book to the list"],
  ["newline: cuts at the first newline", "Add a book\nvalidates isbn", "Add a book"],
  ["2000-char run-on with no sentence end: hard-capped at 80 chars, at a word boundary", "word ".repeat(400).trim(), "word word word word word word word word word word word word word word word word"],
  ["blank (whitespace/punctuation only): falls back to the tool name", "   .  ", "use add_thing"],
];

test.each(textRows)("toolStarterText: %s", (_name, description, expected) => {
  const text = toolStarterText(tool(description));
  expect(text).toBe(expected);
  expect(text.length).toBeLessThanOrEqual(80);
});

describe("EmptyChat starters", () => {
  test("a page that is not home suggests things for that page, by name", async () => {
    const result = await renderEmptyChat({ sessionId: "session-p", send: async () => {}, toggleCreateMode: async () => {}, page: readingPage });
    const texts = result.getAllByRole("button").map((button) => button.textContent ?? "");

    expect(texts.some((text) => /make a page/i.test(text))).toBe(false);
    expect(texts.filter((text) => text.includes("Reading list")).length).toBeGreaterThanOrEqual(1);
    expect(texts.length).toBeGreaterThanOrEqual(2);
    expect(texts.length).toBeLessThanOrEqual(3);
  });

  test("home keeps the make-a-page starter", async () => {
    const result = await renderEmptyChat({ sessionId: "session-h", send: async () => {}, toggleCreateMode: async () => {} });
    const texts = result.getAllByRole("button").map((button) => button.textContent ?? "");

    expect(texts).toContain("Make a page that tracks something you care about");
  });

  test("a page starter that changes the page turns create mode on first; explaining the page does not", async () => {
    const calls: string[] = [];
    const send = async (text: string) => { calls.push(`send:${text}`); };
    const toggleCreateMode = async () => { calls.push("toggle"); };
    const result = await renderEmptyChat({ sessionId: "session-c", send, toggleCreateMode, page: readingPage });
    const buttons = result.getAllByRole("button");
    const explain = buttons.find((button) => button.textContent?.startsWith("Explain"))!;
    const change = buttons.find((button) => button.textContent?.startsWith("Change"))!;

    await act(async () => { fireEvent.click(explain); await Promise.resolve(); await Promise.resolve(); });
    expect(calls).toEqual(["send:Explain what Reading list shows"]);
    await act(async () => { fireEvent.click(change); await Promise.resolve(); await Promise.resolve(); });
    expect(calls).toEqual(["send:Explain what Reading list shows", "toggle", "send:Change how Reading list looks"]);
  });

  test("keeps the starter's text as the composer draft when the toggle is already blocked and send rejects", async () => {
    const toggleCreateMode = async () => {}; // same shape as the ready-phase header toggle: resolves even though it left the send path blocked
    const send = async () => { throw new Error("send is off until page tools refresh. retry create mode."); };
    const result = await renderEmptyChat({ sessionId: "session-1", send, toggleCreateMode });
    const button = result.getAllByRole("button")[0];

    expect(draftStore.get("session-1")).toBe("");
    await act(async () => { fireEvent.click(button); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });

    expect(draftStore.get("session-1")).toBe("Make a page that tracks something you care about");
  });

  test("keeps text the user already typed when the toggle is already blocked and send rejects", async () => {
    draftStore.set("session-typed", "my own typed words");
    const toggleCreateMode = async () => {};
    const send = async () => { throw new Error("send is off until page tools refresh. retry create mode."); };
    const result = await renderEmptyChat({ sessionId: "session-typed", send, toggleCreateMode });
    const button = result.getAllByRole("button")[0];

    expect(draftStore.get("session-typed")).toBe("my own typed words");
    await act(async () => { fireEvent.click(button); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });

    expect(draftStore.get("session-typed")).toBe("my own typed words");
  });

  test("ignores a second click while the first starter is still sending", async () => {
    let resolveSend!: () => void;
    let calls = 0;
    const send = () => { calls += 1; return new Promise<void>((resolve) => { resolveSend = resolve; }); };
    const toggleCreateMode = async () => {};
    const result = await renderEmptyChat({ sessionId: "session-2", send, toggleCreateMode });
    const button = result.getAllByRole("button")[0];

    await act(async () => { fireEvent.click(button); await Promise.resolve(); });
    expect(button.hasAttribute("disabled")).toBe(true);
    fireEvent.click(button);
    fireEvent.click(button);
    expect(calls).toBe(1);

    await act(async () => { resolveSend(); await Promise.resolve(); await Promise.resolve(); });
    expect(button.hasAttribute("disabled")).toBe(false);
  });
});
