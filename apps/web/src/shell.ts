// scripts (dev.test.ts, the real-zeta gate) import zeta/project.ts outside a browser, with no document
const SELECTOR = 'meta[name="achilles-shell"]';
const meta = globalThis.document?.querySelector<HTMLMetaElement>(SELECTOR);
// a serve restart makes a new token: shellFetch replaces this one from a fresh read of the app shell
let token = meta?.content;
meta?.remove();
// web.py's exact 403 texts: a wrong (stale) shell token, and a request that is not same-origin loopback
const REFUSAL = "shell request required";
const NOT_SAME_ORIGIN = "same-origin request required";

export function shellHeaders(): HeadersInit {
  return token ? { "X-Achilles-Shell": token } : {};
}

let refreshing: Promise<string | undefined> | null = null;
/** "restarted": even a fresh token was refused, only a reload helps. "refused": refused for another reason. */
export type ShellRefusal = "restarted" | "refused" | null;
let refusal: ShellRefusal = null;
const listeners = new Set<() => void>();
export const shellRefusal = {
  subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  getSnapshot: () => refusal,
};
function tell(next: ShellRefusal) {
  if (next === refusal) return;
  refusal = next;
  for (const listener of [...listeners]) listener();
}

const refusalText = async (response: Response) => response.status === 403 ? await response.clone().text().catch(() => "") : "";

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
 * token) reads the new token once and retries once. A second refusal shows the restart notice; a not-same-origin
 * refusal shows the neutral notice without a retry. Either response is returned as is.
 */
export async function shellFetch(input: string, init: RequestInit = {}, fetcher: typeof fetch = fetch): Promise<Response> {
  const send = () => {
    const headers = new Headers(init.headers);
    new Headers(shellHeaders()).forEach((value, name) => headers.set(name, value));
    return fetcher(input, { ...init, headers });
  };
  const sent = token;
  const first = await send();
  const firstText = await refusalText(first);
  if (firstText === NOT_SAME_ORIGIN) tell("refused");
  if (firstText !== REFUSAL) return first;
  // another request may have read the new token already
  if (sent === token) await refresh(fetcher);
  const second = await send();
  const secondText = await refusalText(second);
  tell(secondText === REFUSAL ? "restarted" : secondText === NOT_SAME_ORIGIN ? "refused" : null);
  return second;
}
