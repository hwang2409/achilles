import { useEffect, useState, type FormEvent } from "react";
import { shellHeaders } from "../shell";
import { Button } from "../surface/Button";
import { When } from "./healthBits";

type Secret = { name: string; declared: boolean; status: "granted" | "missing" | "revoked"; last_used_at: string | null };

export function PageSecrets({ pageId }: { pageId: string }) {
  const url = `/api/pages/${encodeURIComponent(pageId)}/secrets`;
  const [rows, setRows] = useState<Secret[] | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState<string | null>(null);
  const [empty, setEmpty] = useState(false);
  const [revoking, setRevoking] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    void fetch(url, { headers: shellHeaders(), signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw Error();
        const next: Secret[] = await response.json();
        if (!controller.signal.aborted) setRows(next);
      })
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
      const response = await fetch(`${url}/${encodeURIComponent(name)}`, {
        method: body === undefined ? "DELETE" : "PUT", headers, body,
      });
      if (!response.ok) throw Error();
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
    const form = event.currentTarget;
    const input = form.elements.namedItem("value") as HTMLInputElement;
    if (!input.value) { setEmpty(true); input.focus(); return; }
    const body = JSON.stringify({ value: input.value });
    input.value = "";
    void change(name, body);
  }

  return <section className="health-secrets" aria-labelledby="page-secrets-heading">
    <h2 id="page-secrets-heading">Secrets</h2>
    {error && <p role="alert">{error} <Button disabled={busy} onClick={() => { setError(""); setBusy(true); setAttempt(attempt + 1); }}>Refresh</Button></p>}
    {rows === null ? !error && <p>Loading secrets…</p> : rows.length === 0 ? <p>No secrets declared in the active revision.</p> :
      <ul>{rows.map((secret) => <li key={secret.name}>
        <div className="health-secret-row">
          <code>{secret.name}</code>
          <span>{secret.status}{!secret.declared && " · not declared"}</span>
          <span>Last used: {secret.last_used_at ? <When at={secret.last_used_at} /> : "never"}</span>
          <div className="health-links">
            {secret.declared && editing !== secret.name && <Button disabled={busy} onClick={() => { setEmpty(false); setEditing(secret.name); }}>
              {secret.status === "granted" ? "Replace value" : "Set value"}
            </Button>}
            {secret.status === "granted" && revoking !== secret.name && <Button disabled={busy} onClick={() => setRevoking(secret.name)}>Revoke</Button>}
          </div>
        </div>
        {revoking === secret.name && <div className="health-links health-confirm">
          <span id="secret-revoke-ask">revoke {secret.name}? code that reads it fails until you set a new value.</span>
          <Button autoFocus disabled={busy} aria-describedby="secret-revoke-ask" onClick={() => void change(secret.name)}>confirm</Button>
          <Button disabled={busy} onClick={() => setRevoking(null)}>cancel</Button>
        </div>}
        {editing === secret.name && secret.declared && <form className="health-secret-form" noValidate onSubmit={(event) => save(event, secret.name)}>
          <p>This page can use and transmit this secret. Achilles redacts exact values from server results and logs, not split or transformed values.</p>
          <div className="health-links">
            <label>Value for {secret.name} <input type="password" name="value" autoComplete="new-password" autoFocus maxLength={4096} disabled={busy}
              aria-invalid={empty || undefined} aria-describedby={empty ? "secret-empty" : undefined} onInput={() => setEmpty(false)} /></label>
            <Button type="submit" disabled={busy}>Save and grant</Button>
            <Button disabled={busy} onClick={() => setEditing(null)}>Cancel</Button>
          </div>
          {empty && <p id="secret-empty" role="alert">enter a value to save.</p>}
        </form>}
      </li>)}</ul>}
  </section>;
}
