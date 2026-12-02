// scripts (dev.test.ts, the real-zeta gate) import zeta/project.ts outside a browser, with no document
const SELECTOR = 'meta[name="achilles-shell"]';
const meta = globalThis.document?.querySelector<HTMLMetaElement>(SELECTOR);
// a serve restart makes a new token: shellFetch replaces this one from a fresh read of the app shell
let token = meta?.content;
meta?.remove();
// web.py answers every shell-token refusal with this exact 403 text
const REFUSAL = "shell request required";

export function shellHeaders(): HeadersInit {
  return token ? { "X-Achilles-Shell": token } : {};
}

let refreshing: Promise<string | undefined> | null = null;
let restarted = false;
const listeners = new Set<() => void>();

/** True when even a fresh token was refused: only a reload helps. */
export const shellRestart = {
  subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  getSnapshot: () => restarted,
};

const refused = async (response: Response) => response.status === 403 && await response.clone().text().catch(() => "") === REFUSAL;

// one read at a time; the token stays in memory only (never logged, stored, or put in a URL)
function refresh(fetcher: typeof fetch) {
  refreshing ??= fetcher("/", { credentials: "same-origin", cache: "no-store" })
    .then((response) => response.ok ? response.text() : "")
    .then((html) => { token = new DOMParser().parseFromString(html, "text/html").querySelector<HTMLMetaElement>(SELECTOR)?.content || token; }, () => {})
    .then(() => token)
    .finally(() => { refreshing = null; });
  return refreshing;
}

/**
 * Every shell-authorized request: sends the shell token, and on the server's shell refusal (a restart made a new
 * token) reads the new token once and retries once. A second refusal shows the restart notice and is returned as is.
 */
export async function shellFetch(input: string, init: RequestInit = {}, fetcher: typeof fetch = fetch): Promise<Response> {
  const send = () => {
    const headers = new Headers(init.headers);
    new Headers(shellHeaders()).forEach((value, name) => headers.set(name, value));
    return fetcher(input, { ...init, headers });
  };
  const sent = token;
  const first = await send();
  if (!await refused(first)) return first;
  // another request may have read the new token already
  if (sent === token) await refresh(fetcher);
  const second = await send();
  const failed = await refused(second);
  if (failed !== restarted) {
    restarted = failed;
    for (const listener of [...listeners]) listener();
  }
  return second;
}
