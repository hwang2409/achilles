import { expect, test } from "bun:test";
import { accountsHref, returnTarget } from "./returnPath";

test("a chat's auth error opens Accounts and Settings can go back to that chat", () => {
  const href = accountsHref("/chats/s%2F1");
  expect(href).toBe("/settings?from=%2Fchats%2Fs%252F1#accounts");
  const url = new URL(href, "http://localhost");
  expect(url.pathname).toBe("/settings");
  expect(returnTarget(url.search)).toMatchObject({ path: "/chats/s%2F1", kind: "chat" });
  expect(returnTarget(new URL(accountsHref("/pages/abc"), "http://localhost").search)).toMatchObject({ path: "/pages/abc", kind: "page" });
});

test.each([
  "", "?from=", "?from=https://evil.example/chats/x", "?from=//evil.example/chats/x", "?from=/\\evil.example",
  "?from=javascript:alert(1)", "?from=/settings", "?from=/", "?from=/chats/a/b", "?from=/chats/x/", "?from=/elsewhere",
  "?from=/chats/%E0%A4%A", "?from=/pages/archived", "?from=/chats/new", "?from=/pages/new",
])("the return target is only an exact in-app chat or page route: %s", (search) => {
  expect(returnTarget(search)).toBeNull();
});
