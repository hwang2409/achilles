/**
 * Whether the Achilles server answers. The zeta connection cannot tell: the browser talks to zeta directly, so chats
 * stay "connected" while page, chat-list, and page-action requests fail. While anyone listens, a HEAD of the app
 * shell every `pollMs` (skipped in a hidden tab) decides it; any answer but a proxy's 502–504 means reachable.
 */
export type ServerReach = { subscribe: (listener: () => void) => () => void; getSnapshot: () => boolean };

type Clock = Pick<typeof globalThis, "setTimeout" | "clearTimeout">;
export function createServerReach({ fetcher = (input, init) => fetch(input, init), clock = globalThis, hidden = () => document.hidden, pollMs = 5000 }: {
  fetcher?: (input: string, init: RequestInit) => Promise<Response>; clock?: Clock; hidden?: () => boolean; pollMs?: number;
} = {}): ServerReach {
  let reachable = true;
  let timer: ReturnType<typeof setTimeout> | null = null;
  // one poll loop per subscription period: a loop whose period ended (last listener left) stops after its request
  let period = 0;
  const listeners = new Set<() => void>();
  const schedule = (mine: number) => { timer = clock.setTimeout(() => void check(mine), pollMs); };
  async function check(mine: number) {
    if (!hidden()) {
      const next = await fetcher("/", { method: "HEAD", cache: "no-store", signal: AbortSignal.timeout(pollMs) })
        .then((response) => response.status < 502 || response.status > 504, () => false);
      if (mine !== period) return;
      if (next !== reachable) {
        reachable = next;
        listeners.forEach((listener) => listener());
      }
    }
    schedule(mine);
  }
  return {
    subscribe(listener) {
      listeners.add(listener);
      if (listeners.size === 1) schedule(++period);
      return () => {
        listeners.delete(listener);
        if (listeners.size) return;
        period++;
        if (timer !== null) clock.clearTimeout(timer);
        timer = null;
      };
    },
    getSnapshot: () => reachable,
  };
}

export const serverReach = createServerReach();
