import { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ZetaClient } from "@fulcrum/zeta";
import { Confirmation, reviewText, type ReviewText, type Result } from "../surface/Confirmation";
import { countNotes, createMemoryWriter, memoryWriteAccess, noteNoun, type MemoryAction, type MemoryAttempt, type MemoryOutcome, type MemoryReceipt } from "./memoryWrites";
import { memoryTitle } from "./memoryTitle";
import { isMemoryId, type MemoryRow } from "./reads";

type Feedback = { projectId: string; message: string; receipt?: MemoryReceipt; error: boolean };
type Review = { form: string; sent: MemoryAttempt; origin: HTMLButtonElement };
const focusBack = (origin: HTMLButtonElement, feedback: boolean) => requestAnimationFrame(() => {
  const notice = feedback && document.querySelector<HTMLElement>("[data-memory-feedback]");
  (notice || (origin.isConnected ? origin : document.querySelector<HTMLElement>("[data-memory-tab]")))?.focus();
});

/** The router keeps the review, exact receipt, and writer above a socket remount. Only `start`, called by a button, may take control. */
export function useMemoryActions(control: { live: () => ZetaClient | null; take: () => Promise<string | null> }) {
  const [writer] = useState(() => createMemoryWriter(() => {
    const client = control.live();
    return client && memoryWriteAccess(client, true) ? client : null;
  }));
  const busy = useRef(false);
  const [working, setWorking] = useState(false);
  const [review, setReview] = useState<Review | null>(null);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [refresh, setRefresh] = useState(0);

  const tell = (projectId: string, message: string, error: boolean, receipt?: MemoryReceipt) =>
    setFeedback({ projectId, message, error, receipt });
  function end(origin: HTMLButtonElement, showFeedback: boolean) {
    busy.current = false;
    setWorking(false);
    focusBack(origin, showFeedback);
  }

  async function start(origin: HTMLButtonElement, projectId: string, projectName: string, action: MemoryAction,
    rows: readonly MemoryRow[], prior?: MemoryReceipt) {
    if (busy.current) return;
    busy.current = true;
    const path = location.pathname;
    setWorking(true);
    const reason = control.live() ? null : await control.take();
    if (reason !== null) {
      // A refused takeover does not replace the socket or reset the selected rows.
      tell(projectId, reason, true, prior);
      busy.current = false;
      setWorking(false);
      focusBack(origin, true);
      return;
    }
    const prepared = await writer.prepare(projectId, projectName, action, rows, prior);
    if (location.pathname === path && prepared.sent) {
      setReview({ form: writer.open(), sent: prepared.sent, origin });
      return;
    }
    if (prepared.problem) tell(projectId, prepared.problem, true, prepared.refresh ? undefined : prior);
    if (prepared.refresh) setRefresh((n) => n + 1);
    end(origin, !!prepared.problem);
  }

  function close(attempt: Review, result?: Exclude<MemoryOutcome, { status: "unknown" }>) {
    writer.close(attempt.form);
    setReview(null);
    if (result) {
      const committed = result.status === "committed";
      tell(attempt.sent.projectId, result.message, !committed, committed ? result.receipt : result.refresh ? undefined : attempt.sent.prior);
      if (committed || result.refresh) setRefresh((n) => n + 1);
    }
    end(attempt.origin, !!result);
  }

  async function perform(attempt: Review, check: boolean): Promise<Result<{ status: "committed"; receipt: ReviewText }>> {
    let outcome: MemoryOutcome = { status: "unknown" };
    const detach = writer.attach(attempt.form, (result) => { outcome = result; });
    try { await (check ? writer.checkResult : writer.execute)(attempt.form, attempt.sent); }
    finally { detach(); }
    const result = outcome as MemoryOutcome;
    if (result.status === "unknown") return result;
    close(attempt, result);
    // For external reviews, the adapter owns the terminal notice (including unverified outcomes) after unmount.
    if (result.status === "committed") return { status: "committed", receipt: display(result.message) };
    return result.status === "unverified" ? { status: "unknown" }
      : { status: "failed", reason: result.status === "refused" ? "denied" : result.status, final: true };
  }

  return { working, feedback, refresh, start, dismiss: () => setFeedback(null), dialog: review &&
    <MemoryReview key={review.form} sent={review.sent} keep={() => close(review)}
      execute={() => perform(review, false)} checkResult={() => perform(review, true)} /> };
}
export type MemoryActions = ReturnType<typeof useMemoryActions>;

const display = (value: string, max = 300): ReviewText => value.replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/g, " ").trim().slice(0, max) as ReviewText;
const day = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });
const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

type Operations = Pick<Extract<Parameters<typeof Confirmation>[0], { level: 2 }>, "execute" | "checkResult">;
function MemoryReview({ sent, keep, execute, checkResult }: Operations & { sent: MemoryAttempt; keep: () => void }) {
  const action = sent.mutation.op;
  const accept = action === "accept", undo = action === "undo";
  const noun = noteNoun(sent.rows), count = countNotes(sent.rows), one = sent.rows.length === 1;
  // the reader decides from titles and dates; ids and the revision the write checks against wait in a closed Details
  const fields = undo && sent.prior ? [{ label: reviewText("Change"), value: display(sentence(sent.prior.done)) }]
    : sent.rows.map((row) => ({ label: display(row.created === null ? "No date" : day.format(row.created)), value: display(memoryTitle(row.summary)) }));
  const ids: [string, string][] = [["Project id", sent.projectId], ["Revision", sent.revision.slice(0, 12)],
    ...undo && sent.prior ? [["Version id", sent.prior.versionId] as [string, string], ...sent.prior.ids.map((id): [string, string] => ["Note id", id])]
      : sent.rows.flatMap((row): [string, string][] => [["Note id", row.id], ["From chat", isMemoryId(row.sourceSession) ? row.sourceSession : "unknown"]])];
  // Confirmation has no slot for this, so the Details joins its scrolling body; the newest review is the last one in the page
  const [body, setBody] = useState<Element | null>(null);
  useLayoutEffect(() => setBody([...document.querySelectorAll(".confirmation-dialog .confirmation-body")].at(-1) ?? null), []);
  const label = accept ? reviewText("Accept") : undo ? reviewText("Undo") : display(`Resolve ${count}`);
  return <>
    <Confirmation level={2} kind="memory" external={{ onKeep: keep }} action={label} keep={reviewText("Keep as is")}
      title={accept ? display(`Accept this ${noun}?`) : undo ? reviewText("Undo this change?") : display(`Resolve ${count}?`)}
      effect={accept ? display(`Accept this ${noun}`) : undo ? reviewText("Undo the last change") : label}
      scope={display(sent.projectName, 160)}
      current={accept ? reviewText("Suggested by zeta") : undo ? reviewText("Your last change") : reviewText("In use")}
      after={accept ? reviewText("Reviewed by you") : undo ? reviewText("Back to how it was")
        : one ? reviewText("Done: new prompts no longer include it") : reviewText("Done: new prompts no longer include them")}
      undo={undo ? reviewText("Achilles offers one undo. Zeta keeps the older history.") : reviewText("You can undo this right after.")}
      fields={fields} proof={{ kind: "scope", label: undo ? reviewText("I checked this change") : display(`I checked ${one ? "this" : "these"} ${noun}`) }}
      execute={execute} checkResult={checkResult} />
    {/* the margins match the dialog's own list above */}
    {body && createPortal(<details style={{ marginBottom: 12 }}><summary>Details</summary>
      <dl style={{ margin: "4px 0 0" }}>{ids.map(([name, value], index) => <div key={index}><dt>{name}</dt><dd><code>{display(value)}</code></dd></div>)}</dl>
    </details>, body)}
  </>;
}
