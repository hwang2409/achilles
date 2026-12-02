import "../test-dom";
import { afterEach, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { createRunStore, type RunEvent } from "@fulcrum/core";
import { fromZetaHistory } from "@fulcrum/zeta";
import { BuildReceipt } from "./BuildReceipt";
import { bind, openOnce } from "./buildOwner";
import type { BuiltPage } from "./buildActivity";

afterEach(() => { cleanup(); sessionStorage.clear(); });

const user = { id: "u", role: "user", content: [{ type: "text", text: "a synthetic reading list" }], tool_result: null };
const call = { id: "m", role: "assistant", content: [{ type: "tool_use", tool_call: { id: "c", name: "achilles__create_page", arguments: { route: "/reading-list", title: "reading list" } } }], tool_result: null };
const unavailable = '{"code": "build_unavailable", "hint": "page build isolation is unavailable: docker was not found", "path": "/package/source"}';
const failed = { id: "r", role: "tool", content: [{ type: "text", text: unavailable }], tool_result: { tool_call_id: "c", content: unavailable, is_error: true } };
const made = '{"page_id": "p-reading", "route": "/reading-list"}';
const built = { id: "r", role: "tool", content: [{ type: "text", text: made }], tool_result: { tool_call_id: "c", content: made, is_error: false } };

function storeOf(rows: unknown[], running = false) {
  const store = createRunStore((flush) => flush());
  for (const event of [...fromZetaHistory(rows), { type: running ? "run_start" : "run_end" } as RunEvent]) store.dispatch(event);
  return store;
}

test("N6: a failed build says why, and Try again sends the same request once, even on a double click", () => {
  const sent: string[] = [];
  const view = render(<BuildReceipt pageId="home" sessionId="s-build" store={storeOf([user, call, failed])} retry={(text) => sent.push(text)} open={() => {}} />);
  expect(view.getByRole("status").textContent).toContain("Page build isolation is unavailable.");
  const again = view.getByRole("button", { name: "Try again" });
  fireEvent.click(again);
  fireEvent.click(again);
  expect(sent).toEqual(["a synthetic reading list"]);
});

test("a build this tab started opens its page once when it is done; a build it did not start only offers it", async () => {
  const opened: BuiltPage[] = [];
  const store = storeOf([user, call], true);
  bind("s-mine");
  const mine = render(<BuildReceipt pageId="home" sessionId="s-mine" store={store} retry={null} open={(page) => opened.push(page)} />);
  expect(mine.getByRole("status").textContent).toBe("Building the page…");
  expect(opened).toEqual([]);
  await act(async () => { for (const event of [...fromZetaHistory([built]), { type: "run_end" } as RunEvent]) store.dispatch(event); });
  expect(opened).toEqual([{ id: "p-reading", route: "/reading-list", title: "reading list" }]);
  expect(openOnce("s-mine")).toBe(false);
  mine.rerender(<BuildReceipt pageId="home" sessionId="s-mine" store={store} retry={null} open={(page) => opened.push(page)} />);
  expect(opened).toHaveLength(1);
  cleanup();
  const other = render(<BuildReceipt pageId="home" sessionId="s-other" store={storeOf([user, call, built])} retry={null} open={(page) => opened.push(page)} />);
  expect(opened).toHaveLength(1);
  fireEvent.click(other.getByRole("button", { name: "Open page" }));
  expect(opened).toHaveLength(2);
});
