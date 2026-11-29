import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Dialog } from "./Dialog";
import "./confirmation.css";

declare const safeText: unique symbol;
export type ReviewText = string & { readonly [safeText]: true };
// Product copy only. Dynamic values need an explicit display-safe projection in the adapter.
export function reviewText<const T extends string>(text: string extends T ? never : T): ReviewText;
export function reviewText(text: string): ReviewText { return text as ReviewText; }

type Failure = "changed" | "denied" | "not-applied" | "refused";
const failureCopy: Record<Failure, string> = {
  changed: "not changed. the state changed elsewhere; keep the current state and refresh before trying again.",
  denied: "not changed. check your access before trying again.",
  "not-applied": "not changed. the request did not apply; you can try again.",
  refused: "not changed. too many tabs control zeta, or another app does. close one, then try again.",
};

// `message` replaces the fixed copy; build it with a display-safe projection in the adapter.
// `final`: the same request cannot succeed again, so the review disables its action until it is opened again.
export type Result<C> = C | { status: "unknown" } | { status: "failed"; reason: Failure; message?: ReviewText; final?: true };
type Operation<C> = {
  // Return failed only when the write is known not to have applied. Rejections are unknown.
  execute(): Promise<Result<C>>;
  // Read the outcome of the same attempt. Never repeat the write to find out if it applied.
  checkResult(): Promise<Result<C>>;
};
type Committed = { status: "committed"; receipt: ReviewText };

// every review that locks while its write is in flight: its level, where the user checks the outcome when the review cannot
// confirm it, and how long the review waits for its operation before it unlocks with that message. each wait is the longest
// path the caller's own request limits allow (a takeover of control is 20 s: a 15 s hello and a 5 s project_init), plus a
// margin; a reply the caller would still accept is never cut off. a new review adds its kind here, so the table test covers it
const SIGN_IN = { waitMs: 300_000, waiting: "Waiting for you to finish signing in" } as const;
export const REVIEW_KINDS = {
  // the user signs in in another browser tab: minutes, not seconds
  accountLogin: { level: 2, where: "Accounts", ...SIGN_IN },
  authLogin: { level: 2, where: "Accounts", ...SIGN_IN },
  // login_cancel 20 s, then a 20 s catalog read
  accountLoginCancel: { level: 1, where: "Accounts", waitMs: 45_000 },
  // three 5 s reads, the 5 s switch, then a settle of up to 30 s
  accountSwitch: { level: 2, where: "the account shown in this chat", waitMs: 55_000 },
  // takeover 20 s, then one 16 s limit over the reads and the write
  agentsCancel: { level: 2, where: "the Agents list", waitMs: 40_000 },
  agentsSpawn: { level: 2, where: "the Agents list", waitMs: 40_000 },
  // takeover 20 s, up to 4 writes of 5 s with 3.5 s of backoff, a 5 s refresh
  mcpAdd: { level: 2, where: "Connections", waitMs: 55_000 },
  mcpChange: { level: 2, where: "Connections", waitMs: 55_000 },
  mcpEnabled: { level: 1, where: "Connections", waitMs: 55_000 },
  // takeover 20 s, a 5 s check, the 20 s request, a status settle of up to 23 s, a 5 s refresh
  mcpAuth: { level: 2, where: "Connections", waitMs: 75_000 },
  // takeover 20 s, the 20 s cancel, a status settle of up to 23 s
  mcpAuthCancel: { level: 1, where: "Connections", waitMs: 65_000 },
  // takeover 20 s, a 5 s check, then zeta's own 300 s test deadline and a 5 s close
  mcpTest: { level: 2, where: "Connections", waitMs: 330_000 },
  // up to 4 writes of 10 s with 3.5 s of backoff, and a 10 s re-read
  memory: { level: 2, where: "the project's memory", waitMs: 55_000 },
  // takeover 20 s; the update itself has no limit of its own, so 10 s for it, like the other single writes
  telemetryOff: { level: 1, where: "Settings", waitMs: 30_000 },
  telemetryOn: { level: 2, where: "Settings", waitMs: 30_000 },
} as const satisfies Record<string, { level: 1 | 2; where: string; waitMs: number; waiting?: string }>;
type Kinds = typeof REVIEW_KINDS;
export type ReviewKind<L extends 1 | 2 = 1 | 2> = { [K in keyof Kinds]: Kinds[K]["level"] extends L ? K : never }[keyof Kinds];
const kindOf = (kind: keyof Kinds): { where: string; waitMs: number; waiting?: string } => REVIEW_KINDS[kind];

// `surface`: the trigger's `data-write-surface` id. `kind` sets the bounded wait and the "check" place; a caller cannot omit it.
type Common = { action: ReviewText; keep: ReviewText; effect: ReviewText; surface?: string };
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
  proof: { kind: "name"; name: ReviewText } | { kind: "scope"; name?: never; label?: ReviewText };
  // technical detail the decision does not need: behind a closed Details toggle after undo
  details?: ReviewText;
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

export function Confirmation(props: ConfirmationProps) {
  const id = useId();
  const [phase, setPhase] = useState<Phase>(() => props.external ? "review" : "idle");
  const phaseRef = useRef(phase);
  const transition = (next: Phase) => { phaseRef.current = next; setPhase(next); };
  const [attempt, setAttempt] = useState<ConfirmationProps>(props);
  const [proof, setProof] = useState("");
  const [failure, setFailure] = useState<{ reason: Failure; message?: ReviewText; final?: true } | null>(null);
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const initial = useRef<HTMLElement | null>(null);
  const status = useRef<HTMLParagraphElement>(null);
  const nextFocus = useRef<{ outcome: Outcome; cause: Cause } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const open = phase !== "idle";
  // only a request in flight locks the review; an unknown result unlocks it, so the user can always leave
  const locked = phase === "pending" || phase === "checking";
  const proved = attempt.level === 1 || (attempt.proof.kind === "name"
    ? attempt.proof.name.length > 0 && proof === attempt.proof.name
    : proof === "checked");

  // the Dialog below opened its modal in its own (earlier, child) layout effect; a review keeps its body at the top,
  // so the warning shows before the proof field
  useLayoutEffect(() => { if (open) initial.current?.focus({ preventScroll: attempt.level === 2 }); }, [open]);

  useLayoutEffect(() => {
    const request = nextFocus.current;
    if (!request) return;
    nextFocus.current = null;
    const external = attempt.external;
    const mode = attempt.level === 1 ? "inline" : external && !external.opener ? "external-dialog" : "dialog";
    const target = focusDestination(mode, request.outcome, request.cause);
    if (target === "opener") (external?.opener?.() ?? opener.current)?.focus();
    if (target === "result") {
      status.current?.focus({ preventScroll: true });
      status.current?.scrollIntoView({ block: "nearest" });
    }
  });

  const start = () => {
    setAttempt(props);
    setProof("");
    setFailure(null);
    setReceipt(null);
    transition("review");
  };
  const keep = (cause: Exclude<Cause, "confirm">) => {
    if (phaseRef.current !== "review" && phaseRef.current !== "unknown") return;
    nextFocus.current = { outcome: phaseRef.current === "unknown" ? "unknown" : failure ? "refusal" : "none", cause };
    transition("idle");
    attempt.external?.onKeep?.();
  };
  const run = async (check: boolean) => {
    if (check ? phaseRef.current !== "unknown" : phaseRef.current !== "review" || !proved || failure?.final) return;
    nextFocus.current = { outcome: "none", cause: "confirm" };
    transition(check ? "checking" : "pending");
    setFailure(null);
    // A reviewed operation can require the confirm click’s browser activation.
    // the wait is bounded: no reply in time is an unknown result, and a later reply is ignored. nothing is sent again
    const resolve = async <C extends Committed>(op: Operation<C>): Promise<Result<C>> => {
      const timeout = new Promise<Result<C>>(done => { timer.current = setTimeout(() => done({ status: "unknown" }), kindOf(attempt.kind).waitMs); });
      try { return await Promise.race([check ? op.checkResult() : op.execute(), timeout]); }
      catch { return { status: "unknown" }; }
      finally { clearTimeout(timer.current); }
    };
    const result = attempt.level === 1 ? await resolve(attempt).then(result => {
      if (result.status === "committed") attempt.onCommitted(result.value);
      return result;
    }) : await resolve(attempt);
    nextFocus.current = { outcome: result.status === "committed" ? "success" : result.status === "failed" ? "refusal" : "unknown", cause: "confirm" };
    if (result.status === "unknown") {
      transition("unknown");
    } else if (result.status === "failed") {
      setFailure({ reason: result.reason, message: result.message, final: result.final });
      transition(attempt.level === 1 ? "idle" : "review");
    } else {
      setReceipt({ text: result.receipt, at: new Date() });
      transition("idle");
    }
  };

  const feedback = <p ref={status} tabIndex={-1} className="confirmation-status" data-phase={phase} role={failure ? "alert" : "status"}>
      {phase === "pending" ? kindOf(attempt.kind).waiting ?? (attempt.level === 1 ? "saving…" : "finishing…")
        : phase === "checking" ? "checking result…"
        : phase === "unknown" ? `We could not confirm this. Check ${kindOf(attempt.kind).where} before trying again.`
        : failure ? failure.message ?? failureCopy[failure.reason] : null}
    </p>;
  const checkButton = phase === "unknown" && <button type="button" onClick={() => void run(true)}>check now</button>;
  const proofHint = attempt.level === 2 && phase === "review" && !proved ? `${id}-proof-hint` : undefined;
  const confirmButton = <button ref={node => { if (attempt.level === 1) initial.current = node; }} type={attempt.level === 1 ? "button" : "submit"} onClick={attempt.level === 1 ? () => void run(false) : undefined}
    className="ui-button ui-button-primary" aria-describedby={proofHint} disabled={phase !== "review" || !proved || failure?.final}>{attempt.action}</button>;
  const notice = <div className="confirmation-activity">
    <div role="status">{receipt && <p>{receipt.text} at <time dateTime={receipt.at.toISOString()}>
      {receipt.at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</time></p>}</div>
    {receipt && props.level === 2 && <button type="button" onClick={() => { nextFocus.current = { outcome: "success", cause: "keep" }; setReceipt(null); }}>dismiss receipt</button>}
  </div>;

  if (props.level === 1 && attempt.level === 1) return <section className="confirmation-inline" aria-labelledby={props.external ? `${id}-effect` : `${id}-label`}>
    {!props.external && <div className="confirmation-row">
      <span id={`${id}-label`}>{props.label}</span>
      <span className="confirmation-current">{props.value}</span>
      <button ref={opener} type="button" data-write-surface={props.surface} disabled={open || props.disabled} onClick={start}>{props.action}</button>
    </div>}
    {open && <div role="group" className="confirmation-bar" aria-labelledby={`${id}-effect`}
      onKeyDown={event => { if (event.key === "Escape") { event.stopPropagation(); keep("Escape"); } }}>
      <p id={`${id}-effect`}>{attempt.effect}</p>
      {phase === "review" && <div className="confirmation-actions">
        {confirmButton}
        <button type="button" onClick={() => keep("keep")}>{attempt.keep}</button>
      </div>}
      {feedback}
      {phase === "unknown" && <div className="confirmation-actions">
        {checkButton}
        <button type="button" onClick={() => keep("keep")}>Close</button>
      </div>}
    </div>}
    {!open && feedback}
    {notice}
  </section>;

  if (props.level !== 2 || attempt.level !== 2) return null;
  const step = phase === "pending" ? "confirming…" : phase === "checking" ? "checking…"
    : phase === "unknown" ? "result unknown" : failure ? "not changed" : "review";
  return <>
    {!props.external && <button ref={opener} className="confirmation-trigger" type="button" data-write-surface={props.surface} onClick={start}>{props.action}</button>}
    {open && createPortal(<Dialog className="confirmation-dialog" data-proof={attempt.proof.kind} describedBy={`${id}-effect ${id}-undo`}
      title={attempt.title} actions={<span className="confirmation-step">{step}</span>} closeDisabled={locked} onClose={() => keep("cancel")}
      onKeyDown={event => {
        // Escape stays with this dialog; while the write is in flight, Tab cannot leave the busy controls
        if (event.key === "Escape") event.stopPropagation();
        if (event.key === "Tab" && (phase === "pending" || phase === "checking")) event.preventDefault();
      }}>
      <form onSubmit={event => { event.preventDefault(); event.stopPropagation(); void run(false); }}>
        <div className="confirmation-body">
          <dl>
            <div><dt>what</dt><dd id={`${id}-effect`}>{attempt.effect}</dd></div>
            <div><dt>where</dt><dd>{attempt.scope}</dd></div>
            <div><dt>now → after</dt><dd>{attempt.current} → {attempt.after}</dd></div>
            {attempt.fields?.map(({ label, value }, index) => <div key={index}><dt>{label}</dt>
              <dd>{typeof value === "string" ? value : value.provided ? "provided" : "not provided"}</dd></div>)}
            <div><dt>undo</dt><dd id={`${id}-undo`}>{attempt.undo}</dd></div>
          </dl>
          {attempt.details && <details className="ui-details confirmation-details"><summary>Details</summary><p>{attempt.details}</p></details>}
        </div>
        <div className="confirmation-proof">
          {attempt.proof.kind === "name" ? <label className="confirmation-name">
            <span>type <strong>{attempt.proof.name}</strong> to confirm</span>
            <input ref={node => { initial.current = node; }} type="text" value={proof} onChange={event => setProof(event.currentTarget.value)}
              autoComplete="off" autoCapitalize="none" spellCheck={false} disabled={phase !== "review"} />
          </label> : <label className="confirmation-scope">
            <input ref={node => { initial.current = node; }} type="checkbox" checked={proof === "checked"}
              onChange={event => setProof(event.currentTarget.checked ? "checked" : "")} disabled={phase !== "review"} />
            {attempt.proof.label ?? "i reviewed the scope"}
          </label>}
          {proofHint && <p id={proofHint}>{attempt.proof.kind === "scope" ? "check the box to continue." : "type the name exactly to continue."}</p>}
        </div>
        {feedback}
        <footer className="confirmation-actions">
          {phase === "unknown" ? checkButton : !locked && <button type="button" onClick={() => keep("keep")}>{attempt.keep}</button>}
          {confirmButton}
        </footer>
      </form>
    </Dialog>, document.body)}
    {props.activity && createPortal(notice, props.activity)}
  </>;
}
