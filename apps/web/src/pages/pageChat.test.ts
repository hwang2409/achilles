import { expect, test } from "bun:test";
import type { ActiveChatSnapshot } from "../chat/activeChatOwner";
import { pageChatSession } from "./pageChat";

const ready = (pageId: string, sessionId: string) => ({ phase: "ready", pageId, sessionId } as unknown as Extract<ActiveChatSnapshot, { phase: "ready" }>);

test("a page pane names only its own page's chat, and a new chat holds its slot until the first send settles", () => {
  // the owner still shows the tab before: another page's chat, ready or kept while it reopens, never names this pane
  expect(pageChatSession(ready("other", "s-other"), "p-1", undefined)).toBeUndefined();
  expect(pageChatSession({ phase: "loading", slow: false, previous: ready("other", "s-other") }, "p-1", undefined)).toBeUndefined();
  expect(pageChatSession({ phase: "empty", pageId: "other" }, "p-1", "s-1")).toBe("s-1");
  // this page's chat, and kept through a reconnect
  expect(pageChatSession(ready("p-1", "s-1"), "p-1", undefined)).toBe("s-1");
  expect(pageChatSession({ phase: "offline", previous: null }, "p-1", "s-1")).toBe("s-1");
  expect(pageChatSession({ phase: "error", error: "x" }, "p-1", "s-1")).toBe("s-1");
  // no chat yet: the first send's chat opens mid-send, and the pane keeps naming the new chat's slot
  expect(pageChatSession({ phase: "empty", pageId: "p-1" }, "p-1", undefined)).toBeNull();
  expect(pageChatSession(ready("p-1", "s-new"), "p-1", null)).toBeNull();
});
