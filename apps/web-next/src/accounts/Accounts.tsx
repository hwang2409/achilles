import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { Button } from "../layout/Button";
import { ACCOUNT_LIST_IDLE_FEATURE, AccountReadError, accountStatus, readAccounts, type Account } from "../zeta/accounts";
import { OBSERVER_READ_REASON, supportsFeature, type Connection } from "../zeta/connection";
import { loginIdentity, type createAccountLogin, type LoginTarget } from "./accountLogin";

type Login = ReturnType<typeof createAccountLogin>;
type Attempt = NonNullable<ReturnType<Login["snapshot"]>>;
type Props = {
  connection: Pick<Connection, "client" | "state" | "subscribe" | "withControl" | "retryNow">;
  login: Login;
  /** What opened Settings from an auth error ("chat" or "page"): a sign-in receipt says to go back and send again. */
  returnTo?: string;
};

const resetTime = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", hourCycle: "h23" });
const signedInAt = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const percent = new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 1 });
const relative = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
// zeta's reasons are lower-case clauses; a state line shows them as a sentence
const sentence = (text: string) => text[0]!.toUpperCase() + text.slice(1);
// a usage window in plain words: "This week", not "7d window"
const windowLabel = (minutes: number) => minutes === 10_080 ? "This week" : minutes === 1440 ? "Today"
  : minutes % 1440 === 0 ? `Last ${minutes / 1440} days` : minutes % 60 === 0 ? `Last ${minutes / 60} ${minutes === 60 ? "hour" : "hours"}` : `Last ${minutes} minutes`;
// an account's plain name: the service a person signs in to, then zeta's name for it ("Claude · default"). the raw id is in Details
const SERVICES: Record<string, string> = { anthropic: "Claude", codex: "Codex", openai: "Codex" };
export const accountName = (account: string) => {
  const split = account.indexOf(":");
  const service = split > 0 ? SERVICES[account.slice(0, split)] : undefined;
  return service ? `${service} · ${account.slice(split + 1)}` : account;
};
// Returning to the tab re-reads accounts at most this often.
export const WAKE_READ_MS = 30_000;
// how long a sign-in review waits for zeta to start the sign-in
const START_BOUND_MS = 20_000;

function ago(time: number, now: number) {
  const minutes = Math.floor((now - time) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return relative.format(-minutes, "minute");
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? relative.format(-hours, "hour") : relative.format(-Math.floor(hours / 24), "day");
}

function staleBanner(stale: number, total: number) {
  if (!stale) return null;
  if (stale < total) return `Usage data for ${stale} of ${total} accounts may be out of date.`;
  return total === 1 ? "Usage data may be out of date." : `Usage data for all ${total} accounts may be out of date.`;
}

type SignIn = (target: LoginTarget, opener: HTMLButtonElement) => void;
const providerOf = (account: string): LoginTarget["provider"] => account.startsWith("anthropic:") ? "claude" : "codex";

function AccountRows({ accounts, now, stale, signIn }: { accounts: Account[]; now: number; stale: boolean; signIn?: SignIn }) {
  const rows = accounts.map(account => ({ ...account, status: accountStatus(account, now) }));
  // count only the rows that show usage: a signed-out row shows its status and the sign-in action, no number
  const shown = rows.filter(({ status }) => !status.signIn);
  const banner = staleBanner(shown.filter(({ status }) => status.windows.some(window => window.stale)).length, shown.length);
  return <>{banner && <p className="account-note">{banner}</p>}<ul className="account-rows" aria-label={stale ? "Last loaded accounts" : "Model accounts"} data-stale={stale}>
    {rows.map(({ account, label, current, default: isDefault, usage, status }) => <li key={account}>
      <div className="account-identity">
        <h3>{accountName(account)}</h3>
        <p>{label !== account.slice(account.indexOf(":") + 1) && <span>{label}</span>}
          <span className="account-availability">{status.label}</span>
          {isDefault && <span className="account-default">Default</span>}
          {current && <span>In use</span>}
        </p>
        {status.signIn && signIn && <Button className="btn" aria-label={`Sign in again to ${accountName(account)}`}
          onClick={event => signIn({ provider: providerOf(account), account }, event.currentTarget)}>Sign in again</Button>}
      </div>
      {/* signed out, zeta knows no usage: the row is its status and the action, no number */}
      {!status.signIn && <div className="account-usage">
        {!usage && <p>Usage unavailable</p>}
        {usage?.capturedAt != null && status.windows.map(({ kind, minutes, usedPercent, resetsAt, passed, stale }, index) =>
          <div className="account-window" key={`${kind}-${index}`} data-stale={stale}>
            <div><span>{windowLabel(minutes)}</span><span>{passed && "Was "}{percent.format(usedPercent / 100)} used</span></div>
            <meter high={stale ? undefined : 95} optimum={0} aria-label={`${accountName(account)} usage, ${windowLabel(minutes).toLowerCase()}`} min={0} max={100} value={usedPercent} />
            <p>{passed ? "Reset passed" : <>Resets <time dateTime={new Date(resetsAt).toISOString()}>{resetTime.format(resetsAt)}</time></>}
              {" · last read "}<time dateTime={new Date(usage.capturedAt).toISOString()} title={resetTime.format(usage.capturedAt)}>{ago(usage.capturedAt, now)}</time></p>
          </div>)}
        {status.refreshError && <p className="account-refresh-failed">Usage refresh failed: {status.refreshError}</p>}
      </div>}
      <details><summary>Details</summary><p>Zeta's name for this account: <code>{account}</code>. Use it with <code>/accounts</code> in a chat.</p></details>
    </li>)}
  </ul></>;
}

/** What a sign-in review shows once zeta answered: closed (the provider's tab opened), a reason, or unknown. */
export function signInResult(attempt: ReturnType<Login["snapshot"]>): { done: true } | { done: false; message: string } {
  switch (attempt?.state) {
    case "pending": case "succeeded": return { done: true };
    case "blocked": return { done: false, message: "Could not open the sign-in tab. Allow pop-ups for achilles, then try again." };
    case "contention": return { done: false, message: "A sign-in for this account is already pending." };
    case "failed": return { done: false, message: attempt.detail };
    case undefined: return { done: false, message: "A sign-in is already in progress here." };
    default: return { done: false, message: "Zeta did not say whether sign-in started. Check the list before trying again." };
  }
}

/** The review before a browser sign-in: what it does and where, one action and a way back. Escape goes back. */
function SignInReview({ target, current, login, close }: { target: LoginTarget; current: string; login: Login; close(done: boolean): void }) {
  const action = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  useEffect(() => { action.current?.focus(); action.current?.scrollIntoView({ block: "nearest" }); }, []);
  const name = accountName(loginIdentity(target));
  const start = async () => {
    if (busy) return;
    setBusy(true);
    setMessage(null);
    // the popup opens inside this click, before the first await, so the browser allows it
    const result = signInResult(await login.start(target, AbortSignal.timeout(START_BOUND_MS)));
    setBusy(false);
    if (result.done) close(true); else setMessage(result.message);
  };
  return <div role="group" aria-labelledby="sign-in-review" className="review"
    onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(false); } }}>
    <h3 id="sign-in-review">Review browser sign-in</h3>
    <dl>
      <dt>Effect</dt><dd>Start browser sign-in for {name}</dd>
      <dt>Where</dt><dd>Zeta's account store on this computer</dd>
      <dt>Now</dt><dd>{current}</dd>
      <dt>After</dt><dd>Zeta may save credentials, and the account becomes available</dd>
      <dt>Undo</dt><dd>Cancel while it is pending. After zeta saves credentials, this page cannot sign out.</dd>
    </dl>
    {message && <p role="alert">{message}</p>}
    <div className="review-actions">
      <Button ref={action} className="btn primary" aria-disabled={busy || undefined} onClick={() => void start()}>{busy ? "Starting…" : target.account ? "Sign in again" : "Sign in"}</Button>
      <Button className="btn" onClick={() => close(false)}>Go back</Button>
    </div>
  </div>;
}

const attemptText: Record<Attempt["state"], string> = {
  starting: "Starting browser sign-in…", pending: "Waiting for you to finish signing in", cancelling: "Checking whether sign-in can be cancelled…",
  succeeded: "Signed in", cancelled: "Sign-in cancelled", unknown: "Sign-in result unknown", idle: "Zeta no longer has a sign-in to check",
  blocked: "Could not open the sign-in tab", contention: "A sign-in for this account is already pending", failed: "Sign-in failed",
};

function LoginStatus({ attempt, login, available, returnTo, retry }: { attempt: Attempt; login: Login; available: boolean; returnTo?: string; retry?: SignIn }) {
  const receipt = "at" in attempt ? attempt : null;
  return <section className="account-login" aria-label="Browser sign-in">
    <div role="status">
      <h3>{accountName(loginIdentity(attempt.target))}</h3>
      <p>{attemptText[attempt.state]}{receipt?.state === "succeeded" && <> at <time dateTime={receipt.at.toISOString()}>{signedInAt.format(receipt.at)}</time></>}</p>
      {attempt.state === "pending" && <p>Finish in the tab that opened. This page updates by itself. Reloading this page ends a sign-in that zeta has not saved.</p>}
      {attempt.state === "unknown" && <p>Check the list before trying again. Zeta ends a sign-in it has not saved when its connection closes.</p>}
      {attempt.state === "blocked" && <p>Allow pop-ups for achilles, then try again.</p>}
      {attempt.state === "failed" && <p>{attempt.detail}</p>}
      {receipt?.state === "succeeded" && <p>{available ? "The list shows this account as available for new chats." : "Check the list to see which accounts are available for new chats."}</p>}
    </div>
    {/* cancelling is the safe direction: no review, its one caveat said beside it */}
    {(attempt.state === "pending" || attempt.state === "cancelling") && <div className="review-actions">
      <Button className="btn" aria-disabled={attempt.state === "cancelling" || undefined} onClick={() => void login.cancel()}>Cancel sign-in</Button>
      <span>A save already in progress may still finish.</span>
    </div>}
    {receipt?.state === "succeeded" && returnTo && <p>Go back to the {returnTo} and send your message again. The failed request was not retried.</p>}
    {retry && receipt && ["failed", "blocked", "idle", "contention"].includes(receipt.state)
      && <Button className="btn" onClick={event => retry(receipt.target, event.currentTarget)}>Try again</Button>}
  </section>;
}

/** Accounts in Settings: zeta's model accounts with their usage, and browser sign-in. Read when shown, and on return to the tab. */
export function Accounts({ connection, login, returnTo }: Props) {
  useSyncExternalStore(connection.subscribe, () => connection.state);
  const client = connection.client;
  const attempt = useSyncExternalStore(login.subscribe, login.snapshot);
  const receipt = attempt && "at" in attempt ? attempt : null;
  const active = !!attempt && !receipt;
  const [review, setReview] = useState<{ target: LoginTarget; opener: HTMLButtonElement } | null>(null);
  const signIn: SignIn = (target, opener) => setReview({ target, opener });
  const [readAfter, setReadAfter] = useState<ReturnType<Login["catalog"]>>(null);
  const [last, setLast] = useState<{ client: typeof client; accounts: Account[] } | null>(null);
  const [loading, setLoading] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  // A background (wake) read that failed keeps the rows; the next read clears it.
  const [wakeFailed, setWakeFailed] = useState(false);
  const title = useRef<HTMLHeadingElement>(null);
  // on arrival only: a section switched from its list keeps focus where the list put it
  useEffect(() => { if (!document.activeElement || document.activeElement === document.body) title.current?.focus(); }, []);
  const [now, setNow] = useState(Date.now);
  const supported = !!client && supportsFeature(client, ACCOUNT_LIST_IDLE_FEATURE);
  // an observer tab (zeta was full) reads nothing until it gets control
  const observer = (client as { authority?: string } | null)?.authority === "observer";
  const latestCatalog = login.catalog();
  const refreshed = latestCatalog !== readAfter ? latestCatalog : null;
  const rows = (refreshed?.value.accounts ?? last?.accounts) ?? [];
  const fresh = !!client && (refreshed ? refreshed.client === client : last?.client === client);
  const canSignIn = fresh && supported && !loading && !failure && !active;
  // Re-render when a reset passes or a reading turns stale, so no row reads as current after its time.
  const next = Math.min(...rows.map(row => accountStatus(row, now).next));
  useEffect(() => {
    if (!Number.isFinite(next)) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.min(next - Date.now(), 2 ** 31 - 1));
    return () => clearTimeout(timer);
  }, [next, now]);
  const attempted = useRef(false);
  const inFlight = useRef(false);
  const lastRead = useRef(-Infinity);
  const show = async ({ quiet = false } = {}) => {
    if (!supported || inFlight.current || active || review) return;
    inFlight.current = true;
    lastRead.current = Date.now();
    if (!quiet) {
      setLoading(true);
      setFailure(null);
    }
    const fail = (reason: string) => quiet ? setWakeFailed(true) : setFailure(reason);
    try {
      const result = await connection.withControl(readAccounts);
      if ("refused" in result) fail(result.refused);
      else {
        setFailure(null);
        setWakeFailed(false);
        setReadAfter(latestCatalog);
        setLast({ client: connection.client, accounts: result.value.accounts });
      }
    } catch (error) {
      fail(error instanceof AccountReadError ? error.message : "could not read accounts from zeta.");
    } finally {
      inFlight.current = false;
      setLoading(false);
      setNow(Date.now());
    }
  };
  // Back on the tab (also after sleep, when timers ran late): re-read the clock, and accounts at most every WAKE_READ_MS.
  const wake = useRef(() => {});
  wake.current = () => {
    if (document.visibilityState === "hidden") return;
    setNow(Date.now());
    if (fresh && !observer && Date.now() - lastRead.current >= WAKE_READ_MS) void show({ quiet: true });
  };
  useEffect(() => {
    const onWake = () => wake.current();
    window.addEventListener("focus", onWake);
    document.addEventListener("visibilitychange", onWake);
    return () => { window.removeEventListener("focus", onWake); document.removeEventListener("visibilitychange", onWake); };
  }, []);
  useEffect(() => { attempted.current = false; }, [observer]);
  useEffect(() => {
    if (attempted.current || !supported || observer || fresh || active || review) return;
    attempted.current = true;
    void show();
  });
  const closeReview = (done: boolean) => {
    const opener = review?.opener;
    setReview(null);
    // the review's opener may be gone once the attempt starts: then the title takes focus
    requestAnimationFrame(() => (!done && opener?.isConnected ? opener : title.current)?.focus());
  };
  const phase = connection.state.phase;
  const state = active ? null : loading ? <State>Loading accounts…</State>
    : !client ? (phase === "connecting" ? <State>Connecting to zeta…</State>
      : <State action={<Button className="btn" onClick={() => connection.retryNow()}>Retry now</Button>}>Zeta is not connected. Achilles retries by itself.</State>)
    : !supported ? <State detail="On this version, use /accounts in a chat.">Update zeta to manage accounts here.</State>
    // zeta was full when this tab connected: reading takes control first, if zeta has a free slot now
    : observer && !failure ? <State detail="Close another achilles tab, then try again."
      action={<Button className="btn" onClick={() => void show()}>Try again</Button>}>{sentence(OBSERVER_READ_REASON)}</State>
    : failure ? <State role="alert" detail={sentence(failure)} action={<Button className="btn" onClick={() => void show()}>Try again</Button>}>Could not load accounts.</State>
    : !fresh ? <State>Loading accounts…</State>
    : !rows.length ? <State detail="Sign in to a model provider to start.">No model accounts yet.</State> : null;
  return <section className="set-section" aria-labelledby="accounts-title">
    <h1 id="accounts-title" ref={title} tabIndex={-1}>Accounts</h1>
    {state}
    {wakeFailed && fresh && !failure && !loading && !!rows.length && <p className="account-note" role="status">Could not refresh accounts. Showing the last read.</p>}
    {!!rows.length && (!client || supported || loading) && <AccountRows accounts={rows} now={now} stale={!fresh || active || loading || !!failure} signIn={canSignIn ? signIn : undefined} />}
    {attempt && <LoginStatus attempt={attempt} login={login} returnTo={returnTo} retry={canSignIn ? signIn : undefined}
      available={fresh && rows.some(row => row.account === loginIdentity(attempt.target) && row.available)} />}
    {canSignIn && !rows.length && <div className="review-actions">
      <Button className="btn" onClick={event => signIn({ provider: "claude" }, event.currentTarget)}>Sign in to Claude</Button>
      <Button className="btn" onClick={event => signIn({ provider: "codex" }, event.currentTarget)}>Sign in to Codex</Button>
    </div>}
    {review && <SignInReview target={review.target} login={login} close={closeReview}
      current={rows.find(row => row.account === review.target.account)?.available ? "Signed in, but zeta reports that authentication failed" : "Not available"} />}
  </section>;
}

function State({ children, detail, action, role = "status" }: { children: ReactNode; detail?: string; action?: ReactNode; role?: "status" | "alert" }) {
  return <div className="set-state" role={role}><p>{children}</p>{detail && <p>{detail}</p>}{action}</div>;
}
