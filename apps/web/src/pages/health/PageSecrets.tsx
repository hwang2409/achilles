import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Button } from "../../layout/Button";
import { shellHeaders } from "../../shell";
import { Confirm, healthApi, When } from "./bits";

type Secret = { name: string; declared: boolean; status: "granted" | "missing" | "revoked"; last_used_at: string | null };
const statusText = { granted: "set", missing: "not set", revoked: "revoked" };

/** The page's declared secrets. Shows nothing until the page declares or holds one. Values go only in a PUT body. */
export function PageSecrets({ pageId }: { pageId: string }) {
  const url = healthApi(pageId, "/secrets");
  const [rows, setRows] = useState<Secret[] | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState<string | null>(null);
  const [empty, setEmpty] = useState(false);
  const [revoking, setRevoking] = useState<string | null>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const askId = useId();

  useEffect(() => {
    const controller = new AbortController();
    void fetch(url, { headers: shellHeaders(), cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(String(response.status));
        const next = await response.json() as Secret[];
        if (!controller.signal.aborted) setRows(next);
      })
      // the last good rows stay on screen under the alert
      .catch(() => { if (!controller.signal.aborted) setError("Could not load secrets."); })
      .finally(() => { if (!controller.signal.aborted) setBusy(false); });
    return () => controller.abort();
  }, [url, attempt]);

  async function change(name: string, body?: string) {
    setBusy(true);
    setError("");
    try {
      const headers = new Headers(shellHeaders());
      if (body !== undefined) headers.set("Content-Type", "application/json");
      const response = await fetch(`${url}/${encodeURIComponent(name)}`, { method: body === undefined ? "DELETE" : "PUT", headers, body });
      if (!response.ok) throw new Error(String(response.status));
      setEditing(null);
      setRevoking(null);
      setAttempt((count) => count + 1);
    } catch {
      setError("Could not change the secret. Refresh and try again.");
      setBusy(false);
    }
  }

  function save(event: FormEvent<HTMLFormElement>, name: string) {
    event.preventDefault();
    const input = event.currentTarget.elements.namedItem("value") as HTMLInputElement;
    if (!input.value) { setEmpty(true); input.focus(); return; }
    const body = JSON.stringify({ value: input.value });
    input.value = "";
    void change(name, body);
  }

  if (!error && !rows?.length) return null;
  return <section aria-labelledby="health-secrets">
    <h3 id="health-secrets">Secrets</h3>
    {error && <p role="alert">{error} <Button className="tree-action" disabled={busy} onClick={() => { setError(""); setBusy(true); setAttempt((count) => count + 1); }}>Refresh</Button></p>}
    {!!rows?.length && <ul className="health-list">{rows.map((secret) => <li key={secret.name} className="health-row">
      <div className="health-line">
        <code className="health-name">{secret.name}</code>
        <span className="health-state" data-failed={secret.status !== "granted" || undefined}>{statusText[secret.status]}{!secret.declared && " · not declared"}</span>
      </div>
      <p className="health-meta">last used {secret.last_used_at ? <When at={secret.last_used_at} /> : "never"}</p>
      <div className="health-actions">
        {secret.declared && editing !== secret.name && <Button className="btn" disabled={busy} onClick={() => { setEmpty(false); setRevoking(null); setEditing(secret.name); }}>
          {secret.status === "granted" ? "Replace value" : "Set value"}
        </Button>}
        {secret.status === "granted" && <Button className="btn" disabled={busy} onClick={(event) => { opener.current = event.currentTarget; setEditing(null); setRevoking(secret.name); }}>Revoke</Button>}
      </div>
      {revoking === secret.name && <Confirm id={askId} question={`Revoke ${secret.name}? Code that reads it fails until you set a new value.`} action="Revoke secret"
        busy={busy} opener={opener} onConfirm={() => void change(secret.name)} onCancel={() => setRevoking(null)} />}
      {editing === secret.name && secret.declared && <form className="health-confirm" noValidate onSubmit={(event) => save(event, secret.name)}>
        <p>This page can use and send this secret. Achilles hides exact values in server results and logs, not split or changed values.</p>
        <label className="health-field">Value for {secret.name}
          <input type="password" name="value" autoComplete="new-password" autoFocus maxLength={4096} disabled={busy}
            aria-invalid={empty || undefined} aria-describedby={empty ? `${askId}-empty` : undefined} onInput={() => setEmpty(false)} />
        </label>
        {empty && <p id={`${askId}-empty`} role="alert">Enter a value to save.</p>}
        <div className="health-actions">
          <Button className="btn primary" type="submit" disabled={busy}>Save and grant</Button>
          <Button className="btn" disabled={busy} onClick={() => setEditing(null)}>Cancel</Button>
        </div>
      </form>}
    </li>)}</ul>}
  </section>;
}
