import { useState, type RefObject } from "react";
import { Confirmation, reviewText, type ReviewText, type Result } from "../surface/Confirmation";
import { WRITE_SURFACE } from "../writeSurfaces";
import { needsProjectTrust, trustApplies, type McpAttempt, type McpOutcome, type McpOwner } from "./mcpOwner";
import type { McpRow } from "./mcpReads";
import { Button } from "../surface/Button";

const copy = {
  stale: "Configuration changed elsewhere. Nothing was written; review the refreshed configuration and confirm again.",
  changed: "Configuration changed elsewhere and does not match this action. Review the current configuration.",
  busy: "Zeta is busy. Nothing was written; try again later.",
  unavailable: "Zeta could not read the current project or configuration. Nothing was written.",
  invalid: "Zeta refused the name or fields. Nothing was written.",
  refused: "Nothing was written. Too many tabs control zeta, or another app does. Close one, then try again.",
  unsupported: "Update zeta to manage MCP connections here. Nothing was written.",
  conflict: "Another connection change is in progress. Nothing was sent.",
  cancelled: "This change was cancelled before it was applied.",
} as const;
const labels = { enable: reviewText("Enable"), disable: reviewText("Disable"), trust: reviewText("Trust"), untrust: reviewText("Untrust"), remove: reviewText("Remove") };
const titles = { remove: reviewText("Review remove"), trust: reviewText("Review trust"), untrust: reviewText("Review untrust") };
const keep = reviewText("Keep current config");
const yes = reviewText("enabled"), no = reviewText("disabled");
const running = "running sessions are unchanged until restart.";
const trustEffect = reviewText("zeta will fingerprint the exact current project definition when you trust it. changing its command, arguments, environment, URL, headers, OAuth, or client settings clears this trust.");

export function mcpReceipt(outcome: Extract<McpOutcome, { status: "committed" }>) {
  const base = "new sessions use this configuration. running sessions are unchanged. zeta serve does not need to restart.";
  const restart = outcome.restart;
  if (!restart) return reviewText(`${base} the current configuration matches; restart details were not available.`);
  const sessions = restart.sessions.length ? ` these running sessions may need restart: ${restart.sessions.join(", ")}.`
    : restart.complete ? " no running sessions were reported as needing restart." : "";
  // The owner projects only validated session identities into the receipt.
  return `${base}${sessions}${restart.complete ? "" : " the restart scan was incomplete; other running sessions may need restart."}` as ReviewText;
}

export function mcpFailure(result: Exclude<McpOutcome, { status: "committed" }>): Result<never> {
  if (result.status === "unknown") return { status: "unknown" };
  return { status: "failed", reason: "not-applied", message: reviewText(copy[result.status]), final: true };
}

function operation(owner: McpOwner, reviewed: McpAttempt) {
  let sent = reviewed;
  async function perform(check: boolean): Promise<Result<{ status: "committed"; receipt: ReviewText; value: ReviewText }>> {
    const form = owner.open();
    let outcome: McpOutcome = { status: "unknown" };
    const detach = owner.attach(form, (result) => { outcome = result; });
    try { await (check ? owner.check : owner.execute)(form, sent); }
    finally { detach(); owner.close(form); }
    const result = outcome as McpOutcome;
    if (result.status === "committed") return { status: "committed", receipt: mcpReceipt(result), value: sent.action === "enabled" && sent.value ? yes : no };
    return mcpFailure(result);
  }
  return { execute: () => { sent = { ...reviewed }; return perform(false); }, checkResult: () => perform(true) };
}

type Review = { id: number; sent: McpAttempt; origin: HTMLButtonElement };
export function McpActions({ owner, row, revision, online, heading }: {
  owner: McpOwner; row: McpRow | null; revision?: string; online: boolean; heading: RefObject<HTMLHeadingElement | null>;
}) {
  const [review, setReview] = useState<Review | null>(null);
  const [activity, setActivity] = useState<HTMLDivElement | null>(null);
  const available = online && !!revision;
  const start = (origin: HTMLButtonElement, action: "trusted" | "remove") => {
    if (!available || !row || !revision) return;
    const target = { name: row.name, scope: row.scope, revision };
    setReview((prior) => ({ id: (prior?.id ?? 0) + 1, origin,
      sent: action === "remove" ? { ...target, action } : { ...target, action, value: !row.trusted } }));
  };
  const enable = row && revision && { action: "enabled", name: row.name, scope: row.scope, revision, value: !row.enabled } as const;
  return <>
    {row && <section className="mcp-actions" aria-label="configuration actions">
      {/* untrusted, no new session gets it whatever the stored flag says; Trust is the one next step, so no toggle */}
      {needsProjectTrust(row) ? <div className="confirmation-row"><span>new sessions</span><span className="confirmation-current">Off until trusted</span></div>
        : enable && <Confirmation level={1} kind="mcpEnabled" label={reviewText("new sessions")} value={row.enabled ? yes : no}
        action={row.enabled ? labels.disable : labels.enable} disabled={!available} surface={WRITE_SURFACE.mcpEnabled}
        keep={keep} effect={row.enabled ? reviewText(`new sessions will not receive this configured server; ${running}`)
          : reviewText(`new sessions can receive this configured server if it meets the trust and configuration requirements; ${running}`)}
        {...operation(owner, enable)} onCommitted={() => {}} />}
      <div className="mcp-review-actions">
        {trustApplies(row.scope) && <Button disabled={!available} data-write-surface={WRITE_SURFACE.mcpTrusted}
          onClick={(event) => start(event.currentTarget, "trusted")}>{row.trusted ? "Untrust" : "Trust"}</Button>}
        <Button variant="danger" disabled={!available} data-write-surface={WRITE_SURFACE.mcpRemove} onClick={(event) => start(event.currentTarget, "remove")}>Remove</Button>
      </div>
    </section>}
    <div ref={setActivity} />
    {review && <McpReview key={review.id} owner={owner} sent={review.sent} activity={activity ?? undefined}
      opener={() => review.origin.isConnected && !review.origin.disabled ? review.origin : heading.current} />}
  </>;
}

function McpReview({ owner, sent, activity, opener }: {
  owner: McpOwner; sent: McpAttempt; activity?: HTMLElement; opener: () => HTMLElement | null;
}) {
  const remove = sent.action === "remove";
  const trust = sent.action === "trusted" && sent.value;
  const action = remove ? labels.remove : trust ? labels.trust : labels.untrust;
  // The read projection guarantees a display-safe, round-tripping name; proof must be exact.
  const name = sent.name as ReviewText;
  return <Confirmation level={2} kind={remove ? "mcpRemove" : "mcpChange"} external={{ opener }} activity={activity} title={remove ? titles.remove : trust ? titles.trust : titles.untrust} action={action} keep={keep}
    scope={reviewText(sent.scope)} proof={{ kind: "name", name }}
    current={remove ? reviewText("configuration on disk") : trust ? reviewText("not trusted") : reviewText("trusted")}
    after={remove ? reviewText("configuration deleted") : trust ? reviewText("trusted for new sessions") : reviewText("not trusted for new sessions")}
    effect={remove ? reviewText(`the configuration is deleted from this scope. ${running} any OAuth credential is not deleted.`)
      : reviewText(`trust changes apply to new sessions. ${running}`)}
    undo={remove ? reviewText("this removal cannot be undone here.") : trustEffect}
    {...operation(owner, sent)} />;
}
