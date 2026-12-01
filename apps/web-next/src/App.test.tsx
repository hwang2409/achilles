import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, test } from "bun:test";
import { App } from "./App";
import { createChatCatalogOwner } from "./chat/chatCatalogOwner";

const catalog = () => createChatCatalogOwner({ fetcher: async () => Response.json({ chats: [], next: null }) });

afterEach(cleanup);

test("renders the achilles main landmark", () => {
  render(<App catalog={catalog()} />);
  expect(screen.getByRole("main", { name: "achilles" }).textContent).toContain("No chat open");
});

// Escape fires cancel on the dialog; a caller may read focus in the same task, so no frame is awaited.
function escapePalette() {
  act(() => { fireEvent(screen.getByRole("dialog", { hidden: true }), new Event("cancel", { cancelable: true })); });
}

test("closing the palette returns focus to its opener at once", () => {
  render(<App catalog={catalog()} />);
  const triggers = screen.getAllByRole("button", { name: "Open command palette" });
  fireEvent.click(triggers[1]);
  escapePalette();
  expect(document.activeElement).toBe(triggers[1]);

  // fresh load: nothing is focused, so Ctrl+K falls back to a palette trigger
  (document.activeElement as HTMLElement).blur();
  expect(document.activeElement).toBe(document.body);
  fireEvent.keyDown(window, { key: "k", ctrlKey: true });
  escapePalette();
  expect(triggers).toContain(document.activeElement as HTMLButtonElement);

  const tab = screen.getByRole("button", { name: "New tab" });
  tab.focus();
  fireEvent.keyDown(window, { key: "k", ctrlKey: true });
  escapePalette();
  expect(document.activeElement).toBe(tab);
});
