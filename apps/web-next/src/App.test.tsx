import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, test } from "bun:test";
import { App } from "./App";

afterEach(cleanup);

test("renders the achilles main landmark", () => {
  render(<App />);
  expect(screen.getByRole("main", { name: "achilles" }).textContent).toContain("No chat open");
});

async function escapePalette() {
  fireEvent(screen.getByRole("dialog", { hidden: true }), new Event("cancel", { cancelable: true }));
  await act(() => new Promise((resolve) => requestAnimationFrame(resolve)));
}

test("closing the palette returns focus to its opener", async () => {
  render(<App />);
  const trigger = screen.getAllByRole("button", { name: "Open command palette" })[1];
  fireEvent.click(trigger);
  await escapePalette();
  expect(document.activeElement).toBe(trigger);

  const tab = screen.getByRole("link", { name: "New tab" });
  tab.focus();
  fireEvent.keyDown(window, { key: "k", ctrlKey: true });
  await escapePalette();
  expect(document.activeElement).toBe(tab);
});
