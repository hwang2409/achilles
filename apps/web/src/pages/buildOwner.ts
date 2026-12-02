/**
 * The one owner of this tab's page builds, kept in sessionStorage so a reload of the tab keeps them: the build chats this
 * tab's New page created. `adopted`: its New page tab became the chat's tab; `opened`: its built page opened once.
 * A build that is not adopted yet is the one a reloaded New page resumes.
 */
type Build = { sessionId: string; adopted: boolean; opened: boolean };
type State = { builds: Build[] };
const KEY = "achilles:page-builds";

function read(): State {
  try {
    const value = JSON.parse(sessionStorage.getItem(KEY) ?? "null") as Partial<State> | null;
    const builds = Array.isArray(value?.builds) ? value.builds.filter((build): build is Build => typeof build?.sessionId === "string" && !!build.sessionId) : [];
    return { builds };
  } catch { return { builds: [] }; }
}
const write = (state: State) => { try { sessionStorage.setItem(KEY, JSON.stringify(state)); } catch { /* storage is off: a reload forgets the builds */ } };
const change = (update: (state: State) => State) => write(update(read()));
/** A build this tab created. */
export const isBuild = (sessionId: string) => read().builds.some((build) => build.sessionId === sessionId);
/** The build chat a reloaded New page must resume instead of creating a second one, or null. */
export const unadopted = () => read().builds.find((build) => !build.adopted)?.sessionId ?? null;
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

/** zeta made the build's chat: it is this tab's build, written before the chat creation owner forgets its pending record. */
export const bind = (sessionId: string) => change((state) => ({
  ...state,
  builds: [...state.builds.filter((build) => build.sessionId !== sessionId), { sessionId, adopted: false, opened: false }],
}));
