import { expect, test } from "bun:test";
import { catalogRows, sessionScope, type ApiChat, type ChatScope } from "./chatCatalogOwner";

const now = new Date(2026, 11, 1, 16, 0);
const chat = (session_id: string, title: string | null, updated_at = new Date(2026, 11, 1, 15, 7).toISOString(), page_title = "Home"): ApiChat =>
  ({ session_id, title, first_title: null, page_id: "home", page_title, purpose: "chat", updated_at, last_state: null, state_version: 0, archived_at: null });
// zeta list_sessions rows, as they arrive on the wire (synthetic ids)
const scopes = (...rows: unknown[]) => new Map(rows.map(sessionScope).filter((row): row is [string, ChatScope] => row !== null));

test("only an explicit other-project chat that this serve does not hold is unusable", () => {
  const chats = [chat("in", "a"), chat("out", "b"), chat("held", "c"), chat("unknown", "d"), chat("unlisted", "e"), chat("odd", "f")];
  const rows = catalogRows(chats, scopes(
    { session_id: "in", in_scope: true, resident: false },
    { session_id: "out", in_scope: false, resident: false },
    { session_id: "held", in_scope: false, resident: true },
    { session_id: "unknown", in_scope: null },
    { session_id: "odd", in_scope: "no", resident: "yes" },
    { in_scope: false },
  ), now);
  expect(rows.map((row) => [row.sessionId, row.usable, row.meta])).toEqual([
    ["in", true, "15:07"], ["out", false, "other project · open it in zeta"], ["held", true, "15:07"],
    ["unknown", true, "15:07"], ["unlisted", true, "15:07"], ["odd", true, "15:07"],
  ]);
});

test("scope arriving later greys a row without moving or rekeying any row", () => {
  const chats = [chat("one", "a"), chat("two", "b"), chat("three", "c")];
  const before = catalogRows(chats, new Map(), now);
  const after = catalogRows(chats, scopes({ session_id: "two", in_scope: false, resident: false }), now);
  expect(after.map((row) => row.sessionId)).toEqual(before.map((row) => row.sessionId));
  expect(before.every((row) => row.usable)).toBe(true);
  expect(after.map((row) => row.usable)).toEqual([true, false, true]);
  // an approval on an unusable row is not shown as attention: the row cannot be opened to answer it
  expect(catalogRows([{ ...chats[1]!, last_state: "approval" }], scopes({ session_id: "two", in_scope: false }), now)[0])
    .toMatchObject({ attention: false, meta: "other project · open it in zeta" });
});

test("chats that share a title stay distinguishable; a later page repeating a row does not duplicate it", () => {
  const sunday = new Date(2026, 10, 29, 9, 30).toISOString();
  const rows = catalogRows([
    chat("a", "Fix the build", sunday, "Home"), chat("b", "fix the build ", sunday, "Budget"),
    chat("c", "Fix the build", sunday, "Home"), chat("d", "Other", sunday), chat("a", "Fix the build", sunday, "Home"),
  ], new Map(), now);
  expect(rows.map((row) => row.sessionId)).toEqual(["a", "b", "c", "d"]);
  const twins = rows.slice(0, 3).map((row) => row.twin);
  expect(new Set(twins).size).toBe(3);
  expect(twins[1]).toContain("Budget");
  expect(twins[0]).toContain("1 of 2");
  expect(twins[2]).toContain("2 of 2");
  expect(rows[3]!.twin).toBeNull();
  expect(catalogRows([chat("u", null)], new Map(), now)[0]!.title).toBe("Untitled chat");
});
