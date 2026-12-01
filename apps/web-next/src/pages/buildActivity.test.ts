import { expect, test } from "bun:test";
import { createRunStore, type RunEvent } from "@fulcrum/core";
import { fromZetaHistory } from "@fulcrum/zeta";
import { readBuild, type Build } from "./buildActivity";

// Carried from apps/web create/buildActivity.test.ts: the same zeta history rows, now replayed into the chat's store
// (what a reload or a return to the build tab does) instead of read by the old multi-session poller.
const request = { id: "u", role: "user", content: [{ type: "text", text: "a synthetic reading list" }], tool_result: null };
// Observed from a scripted create_page call on the pinned real Zeta server.
const resultContent = '{"detail_filter_matches": [], "digest": "feada5cd77e082c59d63adb88e51218f0c87d61ea66f1b5b28fc3d31d5e01982", "existing": false, "page_id": "06b6531f0662009cf9c8e086", "route": "/reading-list"}';
const resultOf = (id: string, content: string, is_error = false) => ({ id: `r-${id}`, role: "tool", content: [{ type: "text", text: content }], tool_result: { tool_call_id: id, content, is_error } });
const result = resultOf("create-reading-list", resultContent);
const call = (id = "create-reading-list", name = "achilles__create_page", title = "reading list") =>
  ({ id: `m-${id}`, role: "assistant", content: [{ type: "tool_use", tool_call: { id, name, arguments: { route: "/reading-list", title } } }], tool_result: null });
const failedTurn = { id: "f", role: "assistant", content: [{ type: "text", text: "stopped" }], tool_result: null, failed_turn: { code: "provider_error", message: "synthetic provider failure" } };
const approval = { id: "qa", role: "system", event: "approval_request", request_id: "q-1", tool_call: { id: "create-reading-list", name: "achilles__create_page", arguments: {} }, delegated: false };
const unavailable = '{"code": "build_unavailable", "expected": "a valid build", "hint": "page build isolation is unavailable: docker was not found", "path": "/package/source"}';
const reading = { id: "06b6531f0662009cf9c8e086", route: "/reading-list", title: "reading list" };

function replay(rows: unknown[], running = false) {
  const store = createRunStore((flush) => flush());
  // fulcrum's join adds the session's status after the history rows (session-replay.ts statusEvent)
  for (const event of [...fromZetaHistory(rows), { type: running ? "run_start" : "run_end" } as RunEvent]) store.dispatch(event);
  return readBuild(store);
}

type Row = { name: string; rows: unknown[]; running?: boolean; shown: Partial<Build> | null };
const ROWS: Row[] = [
  { name: "nothing sent is no build", rows: [], shown: null },
  { name: "a message its turn has not answered yet is building, not unfinished", rows: [request], shown: { state: "building", pages: [] } },
  { name: "active running", rows: [request, call()], running: true, shown: { state: "building", pages: [] } },
  { name: "active needs you", rows: [request, call(), approval], running: true, shown: { state: "needs you" } },
  { name: "idle with a confirmed route", rows: [request, call(), result], shown: { state: "done", pages: [reading], why: undefined } },
  { name: "active idle with no result", rows: [request, call()], shown: { state: "unfinished", pages: [] } },
  { name: "unknown result shapes are not pages", rows: [request, call(undefined, "another__create_page"), result, resultOf("orphan", '{"route":"/expenses"}'), call("bad"), resultOf("bad", "not JSON"), call("bare"), resultOf("bare", '{"existing":true}')], shown: { state: "unfinished", pages: [] } },
  { name: "is_error result", rows: [request, call("error"), resultOf("error", "boom", true)], shown: { state: "failed", pages: [], why: "Boom" } },
  { name: "two results, a failure between them (Q3)", rows: [request, call(), result, call("error"), resultOf("error", "boom", true), call("existing", undefined, "expenses"), resultOf("existing", '{"page_id":"expenses","route":"/expenses","existing":true}')], shown: { state: "done", pages: [reading, { id: "expenses", route: "/expenses", title: "expenses" }] } },
  { name: "duplicate history rows", rows: [request, call(), call(), result, result], shown: { state: "done", pages: [reading] } },
  { name: "a create_page approval zeta asks again for after a restart is unfinished", rows: [request, call("again"), resultOf("again", "tool changed after approval: achilles__create_page; request a new approval", true)], shown: { state: "unfinished", pages: [] } },
  { name: "N6: a failed build says why in plain words: the first clause of the hint, no code, no JSON", rows: [request, call("error"), resultOf("error", unavailable, true)], shown: { state: "failed", why: "Page build isolation is unavailable" } },
  { name: "N6: a hint that starts with a path keeps its case", rows: [request, call("error"), resultOf("error", '{"code": "invalid_input", "hint": "src/page.tsx is not a page file", "path": "/source"}', true)], shown: { state: "failed", why: "src/page.tsx is not a page file" } },
  { name: "N6: a compile error is named, not its compiler output", rows: [request, call("error"), resultOf("error", '{"code": "compile_error", "expected": "a valid build", "hint": "src/page.tsx:3:5: ERROR: Expected \\";\\"", "path": "/package/source"}', true)], shown: { state: "failed", why: "The page code did not compile" } },
  { name: "N6: a plain-text tool error shows its first line", rows: [request, call("error"), resultOf("error", "forbidden: create mode is off", true)], shown: { state: "failed", why: "Forbidden: create mode is off" } },
  { name: "N6: a turn that failed with no create_page error still says why", rows: [request, call(), failedTurn], shown: { state: "failed", why: "The build chat stopped with an error" } },
  { name: "a failed turn before a newer message is not this turn's failure", rows: [request, failedTurn, { ...request, id: "u2", content: [{ type: "text", text: "try again" }] }, call(), result], shown: { state: "done", pages: [reading] } },
  { name: "a retry turn that ends without create_page is unfinished, not the earlier failure", rows: [request, call("error"), resultOf("error", unavailable, true), { ...request, id: "u2" }, { id: "m2", role: "assistant", content: [{ type: "text", text: "I could not do it." }], tool_result: null }], shown: { state: "unfinished", why: undefined } },
  // zeta stores a long tool result cut, with a note after it: this JSON does not parse
  { name: "N6: a cut compile error still says the code did not compile, never its JSON", rows: [request, call("error"), resultOf("error", `{"code": "compile_error", "expected": "a valid build", "hint": "${"src/page.tsx:3:5: ERROR ".repeat(500)}\n[output truncated: 16384 bytes total]`, true)], shown: { state: "failed", why: "The page code did not compile" } },
  { name: "N6: a cut error of another code says the page could not be built", rows: [request, call("error"), resultOf("error", '{"code": "build_unavailable", "hint": "page bu', true)], shown: { state: "failed", why: "The page could not be built" } },
  { name: "N6: a refused page address is named for the user, not as the model's instruction", rows: [request, call("error"), resultOf("error", '{"code": "invalid_input", "expected": "pattern ^/", "hint": "Use a valid page route whose first segment is not reserved.", "path": "/route"}', true)], shown: { state: "failed", why: "That page address is not allowed" } },
  { name: "N6: the chat's first message is the request a Try again sends", rows: [{ ...request, content: [{ type: "text", text: `  ${"a long synthetic request ".repeat(12)}  ` }] }, call("error"), resultOf("error", unavailable, true)], shown: { state: "failed", request: "a long synthetic request ".repeat(12).trim() } },
  { name: "N6: a later successful create_page clears the reason", rows: [request, call("error"), resultOf("error", unavailable, true), call(), result], shown: { state: "done", why: undefined } },
  { name: "a canceled create_page call is unfinished, not failed", rows: [request, call("cancel"), resultOf("cancel", "tool execution canceled", true)], shown: { state: "unfinished", pages: [] } },
  { name: "a denied create_page approval is unfinished, not failed", rows: [request, call("deny"), resultOf("deny", "tool execution denied", true)], shown: { state: "unfinished", pages: [] } },
  { name: "a denial with a reason is unfinished, not failed", rows: [request, call("deny"), resultOf("deny", "tool execution denied: not now", true)], shown: { state: "unfinished", pages: [] } },
];

for (const row of ROWS) {
  test(row.name, () => {
    const shown = replay(row.rows, row.running);
    if (row.shown === null) expect(shown).toBeNull();
    else expect({ why: undefined, ...shown }).toMatchObject(row.shown);
  });
}
