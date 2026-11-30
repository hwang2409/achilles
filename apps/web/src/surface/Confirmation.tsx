import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Button } from "./Button";
import { Dialog } from "./Dialog";
import { reviewKey, usePendingReviews, type Held } from "./pendingReviews";
import { kindOf, type ReviewKind } from "./reviewKinds";
import "./confirmation.css";

declare const safeText: unique symbol;
export type ReviewText = string & { readonly [safeText]: true };
// Product copy only. Dynamic values need an explicit display-safe projection in the adapter.
export function reviewText<const T extends string>(text: string extends T ? never : T): ReviewText;
export function reviewText(text: string): ReviewText { return text as ReviewText; }

export type Failure = "changed" | "denied" | "not-applied" | "refused";
const failureCopy: Record<Failure, string> = {
  changed: "Not changed. The state changed elsewhere; keep the current state and refresh before trying again.",
  denied: "Not changed. Check your access before trying again.",
  "not-applied": "Not changed. The request did not apply; you can try again.",
  refused: "Not changed. Too many tabs control zeta, or another app does. Close one, then try again.",
};

// `message` replaces the fixed copy; build it with a display-safe projection in the adapter.
// `final`: the same request cannot succeed again, so the review disables its action until it is opened again.
export type Result<C> = C | { status: "unknown" } | { status: "failed"; reason: Failure; message?: ReviewText; final?: true };
// `signal` aborts at the review's bound, the one timer on the write: a caller limits its requests with it, not with its own
// timeouts, and a request still running then is the owner's unknown result
type Operation<C> = {
  // Return failed only when the write is known not to have applied. Rejections are unknown.
  execute(signal: AbortSignal): Promise<Result<C>>;
  // Read the outcome of the same attempt. Never repeat the write to find out if it applied.
  checkResult(signal: AbortSignal): Promise<Result<C>>;
};
export type Committed = { status: "committed"; receipt: ReviewText };

// `surface`: the trigger's `data-write-surface` id. `kind` sets the bounded wait and the "check" place; a caller cannot omit it.
// `at`: the review's place (a chat, a run). a review with a place outlives its view: the app holds its request there, so the
// same review mounted again at that place shows it, and a second send waits for the first. without one, the review is this view's
type Common = { action: ReviewText; keep: ReviewText; effect: ReviewText; surface?: string; at?: string };
// An external trigger mounts the review already open. A supplied opener is resolved after close.
type External = { onKeep?(): void; opener?(): HTMLElement | null };
type Inline = Common & Operation<Committed & { value: ReviewText }> & {
  level: 1;
  kind: ReviewKind<1>;
  disabled?: boolean;
  onCommitted(value: ReviewText): void;
  proof?: never;
  // its own row (label, value, trigger), or an external trigger (a switch) that owns the row
} & ({ label: ReviewText; value: ReviewText; external?: never } | { external: External; label?: never; value?: never });
type Review = Common & Operation<Committed> & {
  level: 2;
  kind: ReviewKind<2>;
  title: ReviewText;
  scope: ReviewText;
  current: ReviewText;
  after: ReviewText;
  undo: ReviewText;
  fields?: readonly { label: ReviewText; value: ReviewText | { provided: boolean } }[];
  // more the reader may open (ids, revisions), after the list in the scrolling body
  details?: ReactNode;
  proof: { kind: "name"; name: ReviewText } | { kind: "scope"; name?: never; label?: ReviewText };
  external?: External;
  activity?: HTMLElement;
};
export type ConfirmationProps = Inline | Review;

type Phase = "idle" | "review" | "pending" | "unknown" | "checking";
type Receipt = { text: ReviewText; at: Date };
type Outcome = "success" | "refusal" | "unknown" | "none";
type Cause = "keep" | "Escape" | "cancel" | "confirm";

function focusDestination(mode: "inline" | "dialog" | "external-dialog", outcome: Outcome, cause: Cause) {
  if (cause !== "confirm" || outcome === "success") return mode === "external-dialog" ? "stay" : "opener";
  return "result";
}

let mounts = 0;
// a held request decides the phase while it exists; the view only knows whether the user is reviewing
const phaseOf = (held: Held | undefined, view: "idle" | "review", level: 1 | 2): Phase =>
  !held ? view : held.phase !== "failed" ? held.phase : level === 1 ? "idle" : "review";

// the review's place in the app's store, what the store holds there, and this view's own state around it
function useHeldAttempt(props: ConfirmationProps) {
  const reviews = usePendingReviews();
  const [own] = useState(() => `#${++mounts}`);
  const key = props.at === undefined ? own : reviewKey(props.kind, props.at);
  const held = useSyncExternalStore(reviews.subscribe, () => reviews.get(key));
  const [view, setView] = useState<"idle" | "review">(() => props.external ? "review" : "idle");
  const viewRef = useRef(view);
  const [local, setAttempt] = useState<ConfirmationProps>(props);
  const attempt = held?.attempt ?? local;
  return { reviews, key, held, attempt, setAttempt, phase: phaseOf(held, view, attempt.level),
    current: () => phaseOf(reviews.get(key), viewRef.current, attempt.level),
    show: (next: "idle" | "review") => { viewRef.current = next; setView(next); } };
}
// a review shown again after its confirm shows the proof the user gave, not an empty one
const givenProof = (held: Held | undefined, attempt: ConfirmationProps) =>
  !held ? "" : attempt.level === 2 && attempt.proof.kind === "name" ? attempt.proof.name : "checked";
const focusStatus = (status: HTMLElement | null, block: ScrollLogicalPosition) => {
  status?.focus({ preventScroll: true });
  status?.scrollIntoView({ block });
};
// focus goes to this view's opener: a review mounted again at its place has a new one
function returnFocus(request: { outcome: Outcome; cause: Cause }, props: ConfirmationProps, attempt: ConfirmationProps,
  opener: HTMLElement | null, status: HTMLElement | null) {
  const external = props.external;
  const mode = attempt.level === 1 ? "inline" : external && !external.opener ? "external-dialog" : "dialog";
  const target = focusDestination(mode, request.outcome, request.cause);
  if (target === "opener") (external?.opener?.() ?? opener)?.focus();
  if (target === "result") focusStatus(status, "nearest");
}

const statusLine = (phase: Phase, attempt: ConfirmationProps, held: Held | undefined) =>
  phase === "pending" ? kindOf(attempt.kind).waiting ?? (attempt.level === 1 ? "Saving…" : "Finishing…")
  : phase === "checking" ? held?.waitingFirst ? "Your first request is still running. Waiting for its answer…" : "Checking result…"
  : phase === "unknown" ? `We could not confirm this. Check ${kindOf(attempt.kind).where} before trying again.`
  : held?.failure ? held.failure.message ?? failureCopy[held.failure.reason] : null;

export function Confirmation(props: ConfirmationProps) {
  const id = useId();
  const { reviews, key, held, attempt, setAttempt, phase, current, show } = useHeldAttempt(props);
  const failure = held?.failure ?? null;
  const [proof, setProof] = useState(() => givenProof(held, attempt));
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const initial = useRef<HTMLElement | null>(null);
  const status = useRef<HTMLParagraphElement>(null);
  const nextFocus = useRef<{ outcome: Outcome; cause: Cause } | null>(null);
  useEffect(() => () => reviews.release(key, props.at !== undefined), [key]);
  const open = phase !== "idle";
  // only a request in flight locks the review; an unknown result unlocks it, so the user can always leave
  const locked = phase === "pending" || phase === "checking";
  const proved = attempt.level === 1 || (attempt.proof.kind === "name"
    ? attempt.proof.name.length > 0 && proof === attempt.proof.name
    : proof === "checked");

  // the Dialog below opened its modal in its own (earlier, child) layout effect; a review keeps its body at the top,
  // so the warning shows before the proof field
  // a review shown again while its request runs or after it ended starts on its status line: the proof is done and disabled
  useLayoutEffect(() => {
    if (!open) return;
    if (phase === "review") initial.current?.focus({ preventScroll: attempt.level === 2 });
    // centred, so the sheet's sticky footer at 390 does not cover it
    else focusStatus(status.current, "center");
  }, [open]);

  useLayoutEffect(() => {
    const request = nextFocus.current;
    if (!request) return;
    nextFocus.current = null;
    returnFocus(request, props, attempt, opener.current, status.current);
  });

  const start = () => {
    reviews.clear(key);
    setAttempt(props);
    setProof("");
    setReceipt(null);
    show("review");
  };
  const keep = (cause: Exclude<Cause, "confirm">) => {
    const now = current();
    if (now !== "review" && now !== "unknown") return;
    nextFocus.current = { outcome: now === "unknown" ? "unknown" : reviews.get(key)?.failure ? "refusal" : "none", cause };
    reviews.clear(key);
    show("idle");
    props.external?.onKeep?.();
  };
  const run = async (check: boolean) => {
    if (check ? current() !== "unknown" : current() !== "review" || !proved || reviews.get(key)?.failure?.final) return;
    nextFocus.current = { outcome: "none", cause: "confirm" };
    // A reviewed operation can require the confirm click’s browser activation, so the app's owner sends it in this tick.
    const result = await (check ? reviews.check(key) : reviews.send(key, attempt));
    if (!result) return;
    nextFocus.current = { outcome: result.status === "committed" ? "success" : result.status === "failed" ? "refusal" : "unknown", cause: "confirm" };
    if (result.status === "committed") {
      setReceipt({ text: result.receipt, at: new Date() });
      show("idle");
    } else if (result.status === "failed" && attempt.level === 1) show("idle");
  };

  const feedback = <p ref={status} tabIndex={-1} className="confirmation-status" data-phase={phase} role={failure ? "alert" : "status"}>
      {statusLine(phase, attempt, held)}
    </p>;
  const checkButton = phase === "unknown" && <Button onClick={() => void run(true)}>Check now</Button>;
  const proofHint = attempt.level === 2 && phase === "review" && !proved ? `${id}-proof-hint` : undefined;
  // a kind that deletes, discards or cancels commits with the danger Button, whatever proof it asks for
  const confirmButton = <Button ref={node => { if (attempt.level === 1) initial.current = node; }} type={attempt.level === 1 ? "button" : "submit"} onClick={attempt.level === 1 ? () => void run(false) : undefined}
    variant={kindOf(attempt.kind).destructive ? "danger" : "primary"} aria-describedby={proofHint} disabled={phase !== "review" || !proved || failure?.final}>{attempt.action}</Button>;
  const notice = <div className="confirmation-activity">
    <div role="status">{receipt && <p>{receipt.text} at <time dateTime={receipt.at.toISOString()}>
      {receipt.at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</time></p>}</div>
    {receipt && props.level === 2 && <Button onClick={() => { nextFocus.current = { outcome: "success", cause: "keep" }; setReceipt(null); }}>Dismiss receipt</Button>}
  </div>;

  if (props.level === 1 && attempt.level === 1) return <section className="confirmation-inline" aria-labelledby={props.external ? `${id}-effect` : `${id}-label`}>
    {!props.external && <div className="confirmation-row">
      <span id={`${id}-label`}>{props.label}</span>
      <span className="confirmation-current">{props.value}</span>
      <Button ref={opener} data-write-surface={props.surface} disabled={open || props.disabled} onClick={start}>{props.action}</Button>
    </div>}
    {open && <div role="group" className="confirmation-bar" aria-labelledby={`${id}-effect`}
      onKeyDown={event => { if (event.key === "Escape") { event.stopPropagation(); keep("Escape"); } }}>
      <p id={`${id}-effect`}>{attempt.effect}</p>
      {phase === "review" && <div className="confirmation-actions">
        {confirmButton}
        <Button onClick={() => keep("keep")}>{attempt.keep}</Button>
      </div>}
      {feedback}
      {phase === "unknown" && <div className="confirmation-actions">
        {checkButton}
        <Button onClick={() => keep("keep")}>Close</Button>
      </div>}
    </div>}
    {!open && feedback}
    {notice}
  </section>;

  if (props.level !== 2 || attempt.level !== 2) return null;
  const step = phase === "pending" ? "Confirming…" : phase === "checking" ? "Checking…"
    : phase === "unknown" ? "Result unknown" : failure ? "Not changed" : "Review";
  return <>
    {!props.external && <Button ref={opener} className="confirmation-trigger" data-write-surface={props.surface} onClick={start}>{props.action}</Button>}
    {open && createPortal(<Dialog className="confirmation-dialog" data-proof={attempt.proof.kind} describedBy={`${id}-effect ${id}-undo`}
      // an owner that unmounts this review on close (Go back) gets focus back on its opener after the modal is gone
      opener={props.external?.opener && { get current() { return props.external?.opener?.() ?? null; } }}
      title={attempt.title} actions={<span className="confirmation-step">{step}</span>} closeDisabled={locked} onClose={() => keep("cancel")}
      onKeyDown={event => {
        // Escape stays with this dialog; while the write is in flight, Tab cannot leave the busy controls
        if (event.key === "Escape") event.stopPropagation();
        if (event.key === "Tab" && (phase === "pending" || phase === "checking")) event.preventDefault();
      }}>
      <form onSubmit={event => { event.preventDefault(); event.stopPropagation(); void run(false); }}>
        <div className="confirmation-body">
          <dl>
            <div><dt>What</dt><dd id={`${id}-effect`}>{attempt.effect}</dd></div>
            <div><dt>Where</dt><dd>{attempt.scope}</dd></div>
            <div><dt>Now → after</dt><dd>{attempt.current} → {attempt.after}</dd></div>
            {attempt.fields?.map(({ label, value }, index) => <div key={index}><dt>{label}</dt>
              <dd>{typeof value === "string" ? value : value.provided ? "provided" : "not provided"}</dd></div>)}
            <div><dt>Undo</dt><dd id={`${id}-undo`}>{attempt.undo}</dd></div>
          </dl>
          {attempt.details}
        </div>
        <div className="confirmation-proof">
          {attempt.proof.kind === "name" ? <label className="confirmation-name">
            <span>Type <strong>{attempt.proof.name}</strong> to confirm</span>
            <input ref={node => { initial.current = node; }} type="text" value={proof} onChange={event => setProof(event.currentTarget.value)}
              autoComplete="off" autoCapitalize="none" spellCheck={false} disabled={phase !== "review"} />
          </label> : <label className="confirmation-scope">
            <input ref={node => { initial.current = node; }} type="checkbox" checked={proof === "checked"}
              onChange={event => setProof(event.currentTarget.checked ? "checked" : "")} disabled={phase !== "review"} />
            {attempt.proof.label ?? "I reviewed the scope"}
          </label>}
          {proofHint && <p id={proofHint}>{attempt.proof.kind === "scope" ? "Check the box to continue." : "Type the name exactly to continue."}</p>}
        </div>
        {feedback}
        <footer className="confirmation-actions">
          {/* unknown: the way on is a check or Close; the action cannot be sent again from here, so it is not shown */}
          {phase === "unknown" ? <>{checkButton}<Button onClick={() => keep("keep")}>Close</Button></>
            : <>{!locked && <Button onClick={() => keep("keep")}>{attempt.keep}</Button>}{confirmButton}</>}
        </footer>
      </form>
    </Dialog>, document.body)}
    {props.activity && createPortal(notice, props.activity)}
  </>;
}
