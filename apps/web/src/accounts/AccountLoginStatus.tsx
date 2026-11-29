import { Confirmation, reviewText, type Result, type ReviewText } from "../surface/Confirmation";
import { WRITE_SURFACE } from "../writeSurfaces";
import { loginIdentity, type createAccountLogin, type LoginTarget } from "./accountLogin";
import { Button } from "../surface/Button";

type Login = ReturnType<typeof createAccountLogin>;
const resetTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const cancelledReview = { status: "committed", value: reviewText("checked"), receipt: reviewText("sign-in result checked") } as const;

const signInStarted = { status: "committed", receipt: reviewText("sign-in attempt checked") } as const;
/** A sign-in review's result: open in the provider's tab, so the review closes and this status waits for the user; refused
 * before anything opened; or unknown. A review never closes without one. */
export function signInResult(attempt: ReturnType<Login["snapshot"]>): Result<typeof signInStarted> {
  const failed = (message: string) => ({ status: "failed", reason: "not-applied", message: message as ReviewText }) as const;
  switch (attempt?.state) {
    case "pending": case "succeeded": return signInStarted;
    case "blocked": return failed("Could not open the sign-in tab. Allow pop-ups for achilles, then try again.");
    case "contention": return failed("A sign-in for this account is already pending.");
    case "failed": return failed(attempt.detail);
    case undefined: return failed("A sign-in is already in progress here.");
    default: return { status: "unknown" };
  }
}

export function AccountLoginStatus({ attempt, login, available, canSignIn, signIn }: {
  attempt: NonNullable<ReturnType<Login["snapshot"]>>;
  login: Login;
  available: boolean;
  canSignIn: boolean;
  signIn: (target: LoginTarget, opener: HTMLButtonElement) => void;
}) {
  const receipt = "at" in attempt ? attempt : null;
  return <section className="account-login" data-state={attempt.state} aria-label="Browser sign-in">
  <div role="status">
    <h3>{loginIdentity(attempt.target)}</h3>
    <p>{attempt.state === "starting" ? "Starting browser sign-in…"
      : attempt.state === "pending" ? "Waiting for you to finish signing in"
      : attempt.state === "cancelling" ? "Checking whether sign-in can be cancelled…"
      : attempt.state === "settling" ? "Checking the account catalog…"
      : attempt.state === "succeeded" ? "Signed in"
      : attempt.state === "cancelled" ? "Sign-in cancelled"
      : attempt.state === "unknown" ? "Sign-in result unknown"
      : attempt.state === "idle" ? "Zeta no longer has a sign-in to check"
      : attempt.state === "blocked" ? "Could not open the sign-in tab"
      : attempt.state === "contention" ? "A sign-in for this account is already pending"
      : "Sign-in failed"}
      {receipt?.state === "succeeded" && <> at <time dateTime={receipt.at.toISOString()}>{resetTime.format(receipt.at)}</time></>}
    </p>
    {attempt.state === "pending" && <p>Sign-in started. Finish in the tab that opened. This page updates automatically. Reloading this page ends an uncommitted sign-in.</p>}
    {attempt.state === "unknown" && <p>Check the account catalog before trying again. Zeta ends an uncommitted sign-in when its connection closes.</p>}
    {attempt.state === "blocked" && <p>Allow pop-ups for achilles, then try again.</p>}
    {attempt.state === "failed" && <p>{attempt.detail}</p>}
    {receipt?.state === "succeeded" && <p>{available
      ? "The catalog shows this account as available for new chats."
      : "Check the catalog to see which accounts are available for new chats."}</p>}
  </div>
  {(attempt.state === "pending" || attempt.state === "cancelling") && <Confirmation level={1} kind="accountLoginCancel"
    surface={WRITE_SURFACE.accountLoginCancel} label={reviewText("Browser sign-in")} value={reviewText("pending")}
    action={reviewText("Cancel sign-in")} keep={reviewText("Keep signing in")}
    effect={reviewText("cancel this pending browser sign-in? a credential commit already in progress may still finish.")}
    execute={async () => { await login.cancel(); return cancelledReview; }} checkResult={async () => cancelledReview} onCommitted={() => {}} />}
  {canSignIn && receipt && ["failed", "blocked", "idle", "contention"].includes(receipt.state)
    && <Button className="account-action" data-write-surface={WRITE_SURFACE.accountLogin}
      onClick={event => signIn(receipt.target, event.currentTarget)}>Try again</Button>}
</section>;
}
