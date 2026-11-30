import { useEffect, useState, type FormEvent } from "react";
import { shellHeaders } from "../shell";
import { Button } from "../surface/Button";

type Secret = { name: string; declared: boolean; status: "granted" | "missing" | "revoked"; last_used_at: string | null };

export function PageSecrets({ pageId }: { pageId: string }) {
  const url = `/api/pages/${encodeURIComponent(pageId)}/secrets`;
  const [rows, setRows] = useState<Secret[] | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState<string | null>(null);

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
    const body = JSON.stringify({ value: input.value });
    input.value = "";
    void change(name, body);
  }

  return <section className="health-secrets" aria-labelledby="page-secrets-heading">
    <h2 id="page-secrets-heading">Secrets</h2>
    <p>This page can use and transmit this secret. Achilles redacts exact values from server results and logs, not split or transformed values.</p>
    {error && <p role="alert">{error} <Button disabled={busy} onClick={() => { setError(""); setBusy(true); setAttempt(attempt + 1); }}>Refresh</Button></p>}
    {rows === null ? !error && <p>Loading secrets…</p> : rows.length === 0 ? <p>No secrets declared in the active revision.</p> :
      <ul>{rows.map((secret) => <li key={secret.name}>
        <div className="health-secret-row">
          <code>{secret.name}</code>
          <span>{secret.status}{!secret.declared && " · not declared"}</span>
          <span>Last used: {secret.last_used_at ? new Date(secret.last_used_at).toLocaleString() : "never"}</span>
          <div className="health-links">
            {secret.declared && editing !== secret.name && <Button disabled={busy} onClick={() => setEditing(secret.name)}>
              {secret.status === "granted" ? "Replace value" : "Set value"}
            </Button>}
            {secret.status === "granted" && <Button disabled={busy} onClick={() => void change(secret.name)}>Revoke</Button>}
          </div>
        </div>
        {editing === secret.name && secret.declared && <form className="health-secret-form" onSubmit={(event) => save(event, secret.name)}>
          <label>Value for {secret.name} <input type="password" name="value" autoComplete="new-password" required maxLength={4096} disabled={busy} /></label>
          <Button type="submit" disabled={busy}>Save and grant</Button>
          <Button variant="ghost" disabled={busy} onClick={() => setEditing(null)}>Cancel</Button>
        </form>}
      </li>)}</ul>}
  </section>;
}
