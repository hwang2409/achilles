import { describe, expect, test } from "bun:test";
import { parseLastTabs } from "./useWorkspace";

describe("parseLastTabs", () => {
  test.each([
    ["missing", null],
    ["corrupt json", "{\"tabs\":["],
    ["json null", "null"],
    ["a bare list (an older shape)", JSON.stringify([["/chats/a", "Groceries"]])],
    ["tabs not a list", JSON.stringify({ tabs: "chat:a", active: 0 })],
    ["no usable tab", JSON.stringify({ tabs: [null, 3, { kind: "settings", id: "x" }, { kind: "chat", id: "" }, { kind: "page" }], active: 0 })],
  ])("%s reads as no record", (_name, raw) => {
    expect(parseLastTabs(raw)).toBeNull();
  });

  test("keeps only well-formed chat and page tabs, by id and kind only", () => {
    const raw = JSON.stringify({ tabs: [{ kind: "chat", id: "s1", title: "secret text" }, { kind: "page", id: 7 }, "x", { kind: "page", id: "p1" }], active: 1 });
    expect(parseLastTabs(raw)).toEqual({ tabs: [{ kind: "chat", id: "s1" }, { kind: "page", id: "p1" }], active: 1 });
  });

  test("an active index out of range picks the last tab", () => {
    for (const active of [5, -1, 0.5, "0", undefined]) {
      expect(parseLastTabs(JSON.stringify({ tabs: [{ kind: "chat", id: "a" }, { kind: "page", id: "b" }], active }))?.active).toBe(1);
    }
  });
});
