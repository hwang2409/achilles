import type { Connection } from "../zeta/connection";
import type { ActiveChatOwner } from "../chat/activeChatOwner";

/**
 * The one owner of this tab's page builds, kept in sessionStorage so a reload of the tab keeps it:
 * - `builds`: the build chats this tab's New page created. `adopted`: its New page tab became the chat's tab;
 *   `opened`: its built page opened once. A build that is not adopted yet is the one a reloaded New page resumes.
 * - the create mode lease: the home page's create mode is page-global, so this tab turns it on only while one of its builds
 *   can call create_page (`active`), and turns it off again when the last one ends, unless it was on before (`owned` false).
 */
type Build = { sessionId: string; adopted: boolean; opened: boolean };
type State = { builds: Build[]; active: string[]; owned: boolean };
const KEY = "achilles:page-builds";
/** the lease of a first send whose session zeta has not made yet */
const UNBOUND = "";

function read(): State {
  try {
    const value = JSON.parse(sessionStorage.getItem(KEY) ?? "null") as Partial<State> | null;
    const builds = Array.isArray(value?.builds) ? value.builds.filter((build): build is Build => typeof build?.sessionId === "string" && !!build.sessionId) : [];
    const active = Array.isArray(value?.active) ? value.active.filter((id): id is string => typeof id === "string") : [];
    return { builds, active, owned: value?.owned === true };
  } catch { return { builds: [], active: [], owned: false }; }
}
const write = (state: State) => { try { sessionStorage.setItem(KEY, JSON.stringify(state)); } catch { /* storage is off: a reload forgets the builds */ } };
const change = (update: (state: State) => State) => write(update(read()));
const setCreateMode = async (request: typeof fetch, pageId: string, enabled: boolean) => {
  const response = await request(`/api/pages/${encodeURIComponent(pageId)}/create-mode`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled }) });
  if (!response.ok) throw new Error(`could not turn ${enabled ? "on" : "off"} create mode (${response.status})`);
};

async function pageCreateMode(request: typeof fetch, pageId: string) {
  const response = await request(`/api/pages/${encodeURIComponent(pageId)}`, { cache: "no-store" });
  if (!response.ok) throw new Error(`could not open the page (${response.status})`);
  return ((await response.json()) as { create_mode?: unknown }).create_mode === true;
}

/** A build this tab created. */
export const isBuild = (sessionId: string) => read().builds.some((build) => build.sessionId === sessionId);
/** The build chat a reloaded New page must resume instead of creating a second one, or null. */
export const unadopted = () => read().builds.find((build) => !build.adopted)?.sessionId ?? null;
/** A build chat this tab did not create (its Try again): its sends take the lease like this tab's own builds. */
export const claim = (sessionId: string) => { if (!isBuild(sessionId)) change((state) => ({ ...state, builds: [...state.builds, { sessionId, adopted: true, opened: true }] })); };
/** The build's New page tab became its chat's tab. */
export const adopt = (sessionId: string) => change((state) => ({ ...state, builds: state.builds.map((build) => build.sessionId === sessionId ? { ...build, adopted: true } : build) }));
/** True once per build: its built page opens by itself only the first time. */
export function openOnce(sessionId: string) {
  const state = read();
  const build = state.builds.find((item) => item.sessionId === sessionId);
  if (!build || build.opened) return false;
  write({ ...state, builds: state.builds.map((item) => item === build ? { ...item, opened: true } : item) });
  return true;
}

/** Before a build send (`sessionId` null: its chat is not made yet): create mode is on until `end`.
 * `createModeOn`: the page's create mode as just read, or undefined to read it here. */
export async function lease(pageId: string, sessionId: string | null, createModeOn: boolean | undefined, request: typeof fetch = fetch) {
  const state = read();
  const id = sessionId ?? UNBOUND;
  if (!state.active.length && !(createModeOn ?? await pageCreateMode(request, pageId))) {
    await setCreateMode(request, pageId, true);
    state.owned = true;
  }
  write({ ...state, active: [...state.active.filter((item) => item !== id), id] });
}
/** zeta made the build's chat: it is this tab's build, written before the chat creation owner forgets its pending record. */
export const bind = (sessionId: string) => change((state) => ({
  ...state,
  builds: [...state.builds.filter((build) => build.sessionId !== sessionId), { sessionId, adopted: false, opened: false }],
  active: [...state.active.filter((item) => item !== UNBOUND && item !== sessionId), sessionId],
}));
/** The build cannot call create_page now (its turn ended, or its send failed): the last one to end turns create mode off. */
export async function end(pageId: string, sessionId: string | null, request: typeof fetch = fetch) {
  const state = read();
  const id = sessionId ?? UNBOUND;
  if (!state.active.includes(id)) return;
  const active = state.active.filter((item) => item !== id);
  write({ ...state, active });
  if (active.length || !state.owned) return;
  write({ ...read(), owned: false });
  await setCreateMode(request, pageId, false);
}

const POLL_MS = 2000;
const object = (value: unknown) => value !== null && typeof value === "object" ? value as Record<string, unknown> : undefined;
const busy = (row: Record<string, unknown> | undefined) => !!row && (row.state === "running" || row.state === "tool" || (Array.isArray(row.pending_approvals) ? row.pending_approvals.length > 0 : Number(row.pending_approvals) > 0));

/**
 * A build the shown chat is not (the user went to another tab) keeps running in zeta, attached or parked: while one holds
 * a lease, zeta's `status` is read every 2 s, and the lease ends once zeta shows that build idle or no longer holds it.
 * The shown build's receipt ends its own lease.
 */
export function followBuilds(connection: Connection, chat: Pick<ActiveChatOwner, "getSnapshot" | "subscribe">, pageId: string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const shown = () => { const snapshot = chat.getSnapshot(); return snapshot.phase === "ready" ? snapshot.sessionId : null; };
  const unseen = () => read().active.filter((id) => id !== UNBOUND && id !== shown());
  const tick = async () => {
    timer = undefined;
    const client = connection.client;
    if (stopped || !client || !unseen().length) return;
    try {
      const status = object(await client.request("status", {}));
      const attached = object(status?.session)?.session_id;
      const parked = Array.isArray(status?.parked_sessions) ? status.parked_sessions.map(object) : [];
      for (const id of unseen()) {
        const running = id === attached ? busy(status) : busy(parked.find((row) => row?.session_id === id));
        if (!running) await end(pageId, id);
      }
    } catch (error) { console.error("could not read zeta's status for a page build", error); }
    if (!stopped && unseen().length) timer = setTimeout(() => void tick(), POLL_MS);
  };
  const wake = () => { if (!timer && !stopped) timer = setTimeout(() => void tick(), POLL_MS); };
  const unsubscribe = [connection.subscribe(wake), chat.subscribe(wake)];
  wake();
  return () => { stopped = true; unsubscribe.forEach((stop) => stop()); clearTimeout(timer); };
}
