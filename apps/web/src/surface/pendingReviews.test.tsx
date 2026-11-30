import "../test-dom";

// @ts-expect-error Bun supplies this module at test time; the web project does not install Bun types.
import { afterEach, expect, test } from "bun:test";
import type { ConfirmationProps } from "./Confirmation";
import { createPendingReviews, usePendingReviews } from "./pendingReviews";
// bun links CommonJS react-dom before this file's imports run, so it loads only after the DOM above exists.
const { cleanup, render } = await import("@testing-library/react");

afterEach(cleanup);

const key = "agentsSpawn:session";
// a spawn whose request never answers by itself; `runs` counts how often the store sent it
const spawn = () => {
  const runs: AbortSignal[] = [];
  const attempt = { level: 2, kind: "agentsSpawn", at: "session", title: "spawn an agent", action: "spawn agent", keep: "keep draft",
    effect: "spawn worker", scope: "chat", current: "no child", after: "runs", undo: "no", proof: { kind: "scope" },
    execute: (signal: AbortSignal) => { runs.push(signal); return new Promise(() => {}); }, checkResult: async () => ({ status: "unknown" }),
  } as unknown as ConfirmationProps;
  return { attempt, runs };
};

test("the store refuses a second send while the first is pending: nothing is sent and the first stays held", async () => {
  const reviews = createPendingReviews();
  const { attempt, runs } = spawn();
  void reviews.send(key, attempt);
  // the store sends in the caller's tick, so a second request would show here at once
  const second = reviews.send(key, attempt);
  expect([runs.length, reviews.get(key)?.phase], "sent once, still pending").toEqual([1, "pending"]);
  expect(await second, "second send while pending").toBeUndefined();
});

test("after an unknown result whose first request still runs, the store refuses a new send with a plain line", async () => {
  const realTimeout = globalThis.setTimeout;
  const bounds: Array<() => void> = [];
  globalThis.setTimeout = ((run: () => void, ms?: number) => ms === 40_000 ? (bounds.push(run), 0) : realTimeout(run, ms)) as typeof setTimeout;
  try {
    const reviews = createPendingReviews();
    const { attempt, runs } = spawn();
    const first = reviews.send(key, attempt);
    bounds[0]!();
    expect(await first).toEqual({ status: "unknown" });
    // the user leaves the unknown review and confirms again; the first request ignored its abort and has not answered
    reviews.clear(key);
    const second = reviews.send(key, attempt);
    expect([runs.length, reviews.get(key)?.phase], "sent once, the refusal shown").toEqual([1, "failed"]);
    expect(await second, "second send").toEqual({ status: "failed", reason: "not-applied",
      message: "Not sent. Your first request has not answered yet. Check it before you try again." });
  } finally { globalThis.setTimeout = realTimeout; }
});

test("a view rendered with no review store above it fails at once", () => {
  const Probe = () => { usePendingReviews(); return null; };
  const quiet = console.error;
  console.error = () => {};
  try { expect(() => render(<Probe />)).toThrow("usePendingReviews needs a PendingReviewsProvider above it"); }
  finally { console.error = quiet; }
});
