import { createContext, useContext, useId, useState } from "react";
import { Button } from "../layout/Button";
import { ApprovalExpired, type ApprovalMethod } from "../zeta/approvals";

/** How this tab answers approvals: `decide` while it controls the chat, else `reason` says why it cannot. */
export type Approvals = { decide: ((method: ApprovalMethod, requestId: string, always?: boolean) => Promise<unknown>) | null; reason: string | null; hosted?: boolean };
export const ApprovalContext = createContext<Approvals | null>(null);

type Action = "once" | "always" | "deny";
const WORKING: Record<Action, string> = { once: "Allowing…", always: "Allowing…", deny: "Denying…" };

/** The pending approval's answers. Without a provider (a read-only transcript) there are none. One answer at a time:
 * a second click while one is out does nothing, and an expired request shows why and offers no answer. */
export function ApprovalActions({ requestId, tool }: { requestId: string; tool: string }) {
  const approvals = useContext(ApprovalContext);
  const reasonId = useId();
  const [sending, setSending] = useState<Action | null>(null);
  const [error, setError] = useState<{ text: string; expired: boolean } | null>(null);
  if (!approvals) return null;
  // the answers go away: focus that was on one stays in the card, on the reason
  if (error?.expired) return <p role="alert" tabIndex={-1} ref={(note) => { if (note && document.activeElement === document.body) note.focus(); }}>{error.text}</p>;
  const { decide, reason, hosted } = approvals;
  const answer = (action: Action) => async () => {
    if (!decide || sending) return;
    setSending(action); setError(null);
    try { await decide(action === "deny" ? "deny" : "approve", requestId, action === "always"); }
    catch (failure) { setError({ text: failure instanceof Error ? failure.message : String(failure), expired: failure instanceof ApprovalExpired }); }
    finally { setSending(null); }
  };
  const note = error?.text ?? (decide ? null : reason);
  // aria-disabled, not disabled: focus stays on the button while it works, and a read-only tab can still reach the reason.
  const props = (action: Action) => ({ "aria-disabled": !decide || sending !== null || undefined, "aria-describedby": note ? reasonId : undefined, onClick: () => void answer(action)() });
  return <>
    <div className="approval-actions">
      <Button className="btn primary" data-action="approve" {...props("once")}>{sending === "once" ? WORKING.once : "Allow once"}</Button>
      {!hosted && <Button className="btn" data-action="approve-always" title={`Always allow ${tool} in this chat`} {...props("always")}>{sending === "always" ? WORKING.always : "Allow for this chat"}</Button>}
      <Button className="btn" data-action="deny" {...props("deny")}>{sending === "deny" ? WORKING.deny : "Deny"}</Button>
    </div>
    {hosted && <p>Tools run as the service user without an OS sandbox. Prefix rules reduce mistakes; aliases, wrappers, and other spellings can bypass them. Review and approve each command yourself.</p>}
    {note && <p id={reasonId} role={error ? "alert" : undefined}>{note}</p>}
  </>;
}
