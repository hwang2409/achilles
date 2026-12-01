import { useId, useRef, useState, type MouseEvent } from "react";
import { Button } from "../../layout/Button";
import { shellHeaders } from "../../shell";
import { Confirm, CopyButton, healthApi, When } from "./bits";

/** A declared hook. `enabled` means it holds a bearer: hooks are on by default, but each takes deliveries only after its first bearer. */
export type Webhook = { name: string; job: string; path: string; enabled: boolean; last_received_at: string | null };
type Action = "rotate" | "revoke";

// the asks before a change that breaks live senders
const ask: Record<Action, string> = {
  rotate: "Rotate the bearer? Senders that use the old bearer stop working.",
  revoke: "Revoke the bearer? Senders stop working until you issue a new one.",
};

export function WebhookRow({ pageId, hook, onChanged }: { pageId: string; hook: Webhook; onChanged: () => void }) {
  // the one-time bearer lives only in this state: never in a URL, a log, or the DOM after Hide or unmount
  const [bearer, setBearer] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [pending, setPending] = useState<Action | null>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const askId = useId();
  const url = new URL(hook.path, location.origin).href;

  async function configure(action: Action) {
    setPending(null);
    setBearer(null);
    setBusy(true);
    setError(false);
    try {
      const response = await fetch(healthApi(pageId, `/webhooks/${encodeURIComponent(hook.name)}/${action}`), { method: "POST", headers: shellHeaders() });
      if (!response.ok) throw new Error(String(response.status));
      const issued = (await response.json() as { bearer?: unknown }).bearer;
      setBearer(typeof issued === "string" ? issued : null);
      onChanged();
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }
  const open = (action: Action) => (event: MouseEvent<HTMLButtonElement>) => {
    opener.current = event.currentTarget;
    // a hook without a bearer has no senders, so issuing one asks nothing
    if (action === "rotate" && !hook.enabled) void configure("rotate");
    else setPending(action);
  };

  return <li className="health-row">
    <div className="health-line">
      <span className="health-name">{hook.name}</span>
      <span className="health-state" data-failed={!hook.enabled || undefined}>{hook.enabled ? "receiving" : "needs a bearer"}</span>
    </div>
    <p className="health-meta">runs {hook.job} · last delivery {hook.last_received_at ? <When at={hook.last_received_at} /> : "never"}</p>
    <p className="health-meta"><code>{url}</code></p>
    <div className="health-actions">
      <Button className="btn" disabled={busy} onClick={open("rotate")}>{hook.enabled ? "Rotate bearer" : "Issue bearer"}</Button>
      {hook.enabled && <Button className="btn" disabled={busy} onClick={open("revoke")}>Revoke</Button>}
    </div>
    {pending && <Confirm id={askId} question={ask[pending]} action={pending === "rotate" ? "Rotate bearer" : "Revoke bearer"} busy={busy} opener={opener}
      onConfirm={() => void configure(pending)} onCancel={() => setPending(null)} />}
    {error && <p role="alert">Could not change this webhook. Try again.</p>}
    {bearer && <div className="health-reveal" role="group" aria-label={`New bearer for ${hook.name}`}>
      <p role="status">Copy this bearer now. Achilles will not show it again.</p>
      <code className="health-secret">{bearer}</code>
      <div className="health-actions">
        <CopyButton value={bearer} label="Copy bearer" />
        <CopyButton value={url} label="Copy URL" />
        <Button className="btn" autoFocus onClick={() => { setBearer(null); opener.current?.focus(); }}>Hide</Button>
      </div>
    </div>}
  </li>;
}
