import { createContext, useContext, useEffect, useId, useRef, useState } from "react";
import type { ZetaClient } from "@fulcrum/zeta";
import type { createRunStore } from "@fulcrum/core";
import { accountsHref } from "../accounts/returnPath";
import { Button } from "../layout/Button";
import { accountRecovery, readAccounts } from "../zeta/accounts";

/** The chat's auth recovery: the error row it belongs to, and how this tab may act on it. `client` only while this tab
 * controls the chat, which is then zeta's active session (account_switch acts on that session only); `live` rechecks
 * that at click time. */
export type AuthRecoveryTarget = { id: string; sessionId: string; client: ZetaClient | null; live: (client: ZetaClient) => boolean; reason: string };
export const AuthRecoveryContext = createContext<AuthRecoveryTarget | null>(null);

/** The newest auth error, if the chat's last reply, error, tool, or prompt row is one: a later success clears it. */
export function authErrorRow(store: ReturnType<typeof createRunStore> | null): string | null {
  if (!store) return null;
  const state = store.getState();
  if (state.turn !== "idle") return null;
  for (let index = state.outline.length - 1; index >= 0; index -= 1) {
    const item = store.getItem(state.outline[index]!.id);
    if (!item || !["error", "message", "tool", "user"].includes(item.type)) continue;
    if (item.type !== "error" || item.event.type !== "error") return null;
    return item.event.error.code === "auth_error" ? item.id : null;
  }
  return null;
}

type Recovery = ReturnType<typeof accountRecovery>;
type Phase = { kind: "idle" } | { kind: "review" } | { kind: "switching" } | { kind: "done"; text: string } | { kind: "failed"; text: string };

function switchError(error: unknown) {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === -32004) return "zeta is busy. Switch again when the running work ends.";
  if (code === -32003) return "this chat is not active in zeta. Reopen it, then switch.";
  return `could not switch: ${error instanceof Error ? error.message : String(error)}`;
}

/**
 * Recovery for the chat's newest auth error: which account failed, sign in again in Settings (and come back here), or
 * switch this chat to another signed-in account of the same provider after a review. The chat stays on its account
 * until the person switches it; the failed request is never retried by itself. `error`: zeta's error text (the card
 * replaces the error row).
 */
export function AuthRecovery({ id, error }: { id: string; error?: string }) {
  const target = useContext(AuthRecoveryContext);
  const reasonId = useId();
  // undefined: reading; null: the failed account is not known (or the read failed)
  const [recovery, setRecovery] = useState<Recovery | undefined>();
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const switching = useRef(false);
  const client = target?.client ?? null;
  const sessionId = target?.sessionId;
  useEffect(() => {
    if (!client || !sessionId) return;
    let live = true;
    void readAccounts(client, sessionId).then((catalog) => { if (live) setRecovery(accountRecovery(catalog.accounts)); }, () => { if (live) setRecovery(null); });
    return () => { live = false; };
  }, [client, sessionId]);
  if (!target || target.id !== id) return null;

  const failed = recovery?.failed.account;
  const to = recovery?.target?.account;
  const canSwitch = Boolean(client && to);
  const why = !client ? target.reason : recovery === null ? "Could not tell which account failed. Open accounts to check." : recovery && !to ? "Sign in to another account of this provider to switch." : null;
  async function commit() {
    if (!client || !to || !sessionId || switching.current) return;
    // control can move between the review and the click: the switch goes out only from the controlling tab
    if (!target!.live(client)) { setPhase({ kind: "failed", text: target!.reason }); return; }
    switching.current = true;
    setPhase({ kind: "switching" });
    try {
      await client.request("account_switch", { session_id: sessionId, account: to }, { timeoutMs: 15_000 });
      setPhase({ kind: "done", text: `Switched this chat to ${to}. The failed request was not retried: send your message again.` });
      setRecovery(accountRecovery((await readAccounts(client, sessionId)).accounts));
    } catch (error) {
      setPhase((now) => now.kind === "done" ? now : { kind: "failed", text: switchError(error) });
    } finally { switching.current = false; }
  }

  return <section className="auth-recovery" aria-labelledby={`${reasonId}-title`}>
    <h2 id={`${reasonId}-title`}>This chat can't reach its account</h2>
    {error && <p className="m">{error}</p>}
    <p>{failed ? <><code>{failed}</code> failed to sign in.</> : "Its account failed to sign in."} The chat stays on its account until you switch it.</p>
    {phase.kind === "review" ? <div className="auth-review" role="group" aria-label="Review the account switch">
      <p>Switch this chat from <code>{failed}</code> to <code>{to}</code>? Later turns use <code>{to}</code>. The failed request is not retried.</p>
      <div className="auth-actions">
        <Button className="btn primary" onClick={() => void commit()}>Switch to {to}</Button>
        <Button className="btn" onClick={() => setPhase({ kind: "idle" })}>Keep {failed}</Button>
      </div>
    </div> : <div className="auth-actions">
      <a className="btn" href={accountsHref(`/chats/${sessionId}`)}>{failed ? `Sign in to ${failed} again` : "Open accounts"}</a>
      <Button className="btn" aria-disabled={!canSwitch || phase.kind === "switching" || undefined} aria-describedby={why ? reasonId : undefined}
        onClick={() => { if (canSwitch && phase.kind !== "switching") setPhase({ kind: "review" }); }}>
        {phase.kind === "switching" ? "Switching…" : to ? `Switch this chat to ${to}` : "Switch this chat to another account"}
      </Button>
    </div>}
    {why && phase.kind === "idle" && <p id={reasonId} className="m">{why}</p>}
    {(phase.kind === "done" || phase.kind === "failed") && <p role={phase.kind === "failed" ? "alert" : "status"}>{phase.text}</p>}
  </section>;
}
