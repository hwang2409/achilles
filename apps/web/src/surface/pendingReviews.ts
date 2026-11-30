import { createContext, useContext, useEffect, useState, useSyncExternalStore } from "react";
import type { Committed, ConfirmationProps, Failure, Result, ReviewText } from "./Confirmation";
import { kindOf, type ReviewKind } from "./reviewKinds";

type Outcome = Result<Committed & { value?: ReviewText }>;
// a review's request, from the confirm click until it commits or the user leaves the review. "failed" is known not applied.
// `waitingFirst`: "check now" waits for the first request's own answer, because that request has not answered yet
export type Held = {
  attempt: ConfirmationProps;
  phase: "pending" | "checking" | "unknown" | "failed";
  failure?: { reason: Failure; message?: ReviewText; final?: true };
  waitingFirst?: true;
};
const unknown: Outcome = { status: "unknown" };
const stillRunning = "Not sent. Your first request has not answered yet. Check it before you try again." as ReviewText;
const busy = (held?: Held) => held?.phase === "pending" || held?.phase === "checking";

/** The one owner of every review's request: its phase, its bounded wait, and its result. Views only render it. */
export function createPendingReviews() {
  const held = new Map<string, Held>();
  // each place's sent request until it answers, also after its wait ended
  const sent = new Map<string, Promise<Outcome>>();
  // views that left while their request was in flight; nothing will show its result
  const orphans = new Set<string>();
  const listeners = new Set<() => void>();
  const publish = (key: string, entry?: Held) => {
    if (entry) held.set(key, entry);
    else held.delete(key);
    listeners.forEach((listener) => listener());
  };
  return {
    get: (key: string) => held.get(key),
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    /** The place of a held review of this kind whose place starts with `prefix`. */
    find(kind: ReviewKind, prefix: string) {
      for (const key of held.keys()) if (key.startsWith(reviewKey(kind, prefix))) return key.slice(kind.length + 1);
    },
    /** The user left the review. A request in flight stays held. */
    clear(key: string) { if (held.has(key) && !busy(held.get(key))) publish(key); },
    /** The view unmounted. A placed review keeps a request in flight or an unknown result for its next view. */
    release(key: string, placed: boolean) {
      const entry = held.get(key);
      if (busy(entry)) { if (!placed) orphans.add(key); }
      else if (entry && (!placed || entry.phase === "failed")) publish(key);
    },
    /** Send the review's request once. Refuses while a request for this place is in flight. */
    async send(key: string, attempt: ConfirmationProps): Promise<Outcome | undefined> {
      const entry = held.get(key);
      if (busy(entry) || entry?.failure?.final) return undefined;
      if (sent.has(key)) {
        const refused = { status: "failed", reason: "not-applied", message: stillRunning } as const;
        publish(key, { attempt, phase: "failed", failure: refused });
        return refused;
      }
      publish(key, { attempt, phase: "pending" });
      const { request, result } = bounded(attempt, (signal) => attempt.execute(signal));
      sent.set(key, request);
      const done = () => { if (sent.get(key) === request) sent.delete(key); };
      request.then(done, done);
      return settle(key, attempt, await result);
    },
    /** Check an unknown result: the first request's own answer while it has not answered, else a read-only check. */
    async check(key: string): Promise<Outcome | undefined> {
      const entry = held.get(key);
      if (entry?.phase !== "unknown") return undefined;
      const first = sent.get(key);
      publish(key, { attempt: entry.attempt, phase: "checking", ...(first ? { waitingFirst: true } : {}) });
      return settle(key, entry.attempt, await bounded(entry.attempt, (signal) => first ?? entry.attempt.checkResult(signal)).result);
    },
  };
  function settle(key: string, attempt: ConfirmationProps, result: Outcome) {
    if (result.status === "committed" && attempt.level === 1) attempt.onCommitted(result.value!);
    publish(key, orphans.delete(key) || result.status === "committed" ? undefined
      : result.status === "unknown" ? { attempt, phase: "unknown" }
      : { attempt, phase: "failed", failure: { reason: result.reason, message: result.message, final: result.final } });
    return result;
  }
}
// the bound: the only timer on this write. it ends the wait as unknown and aborts what the caller still runs for it.
// `start` runs in the caller's tick: an operation can need the click's browser activation
function bounded(attempt: ConfirmationProps, start: (signal: AbortSignal) => Promise<Outcome>) {
  const bound = new AbortController();
  let request: Promise<Outcome>;
  try { request = start(bound.signal); } catch { request = Promise.resolve(unknown); }
  // no reply in time is an unknown result, and a later reply is ignored. nothing is sent again
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<Outcome>((done) => { timer = setTimeout(() => { done(unknown); bound.abort(); }, kindOf(attempt.kind).waitMs); });
  const result = Promise.race([request, timeout]).catch(() => unknown).finally(() => clearTimeout(timer));
  return { request, result };
}
export type PendingReviews = ReturnType<typeof createPendingReviews>;

export const reviewKey = (kind: ReviewKind, at: string) => `${kind}:${at}`;
// one store for the whole app, above every route: a view that unmounts cannot take a request with it. the app's root
// provides it; with no provider there is no store, so a view rendered outside one fails at once
const context = createContext<PendingReviews | null>(null);
export const PendingReviewsProvider = context.Provider;
export function usePendingReviews() {
  const reviews = useContext(context);
  if (!reviews) throw new Error("usePendingReviews needs a PendingReviewsProvider above it");
  return reviews;
}
/** The attempt held at this place, so its owner can mount the review again. It comes one effect after the owner mounts:
 * a child's modal opens before its parent's, so a review mounted with its dialog at once would end up under that dialog. */
export function useHeldReview(kind: ReviewKind, at: string | undefined): ConfirmationProps | undefined {
  const reviews = usePendingReviews();
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  const attempt = useSyncExternalStore(reviews.subscribe, () => at === undefined ? undefined : reviews.get(reviewKey(kind, at))?.attempt);
  return mounted ? attempt : undefined;
}
