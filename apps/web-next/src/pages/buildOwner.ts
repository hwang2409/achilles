import type { Connection } from "../zeta/connection";
import { parkedRows, subscribeParked } from "../zeta/parked";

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

/** A build this tab shows another chat over keeps running parked in zeta: its lease ends when zeta lists it idle or drops it. */
export function followParked(connection: Connection, pageId: string) {
  let client: object | null = null;
  let unsubscribe = () => {};
  const seen = new Set<string>();
  const check = () => {
    const rows = parkedRows(client);
    for (const id of read().active) {
      const row = rows.find((item) => item.session_id === id);
      if (row && (row.state !== "idle" || row.pending_approvals)) { seen.add(id); continue; }
      if (row || seen.has(id)) { seen.delete(id); void end(pageId, id).catch((error: unknown) => console.error(error)); }
    }
  };
  const follow = () => {
    if (connection.client === client) return;
    unsubscribe(); seen.clear();
    client = connection.client;
    unsubscribe = client ? subscribeParked(client, check) : () => {};
    check();
  };
  const stop = connection.subscribe(follow);
  follow();
  return () => { stop(); unsubscribe(); };
}
