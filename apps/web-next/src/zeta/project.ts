import type { ZetaClient } from "@fulcrum/zeta";
import { shellHeaders } from "../shell";

export const PROJECT_INIT_FEATURE = "project_init_v1";
export const PAGES_PROJECT_NAME = "achilles pages";

const readableProjects = new WeakMap<ZetaClient, string>();
/** The project holding page chats, if confirmed on this connection. */
export const readablePagesProject = (client: ZetaClient | null) => client ? readableProjects.get(client) : undefined;
/** zeta answers -32004 while another process writes its project registry; the call is safe to repeat. */
const BUSY_RETRIES_MS = [100, 300, 900];
const TIMEOUT_MS = 5_000;

// one line per distinct problem per page load, not one per reconnect
const logged = new Set<string>();
const warnOnce = (line: string) => { if (!logged.has(line)) console.warn(line); logged.add(line); };

/**
 * Registers the pages root (every page workspace sits below it) as one zeta directory project, so each new chat joins
 * it. Idempotent in zeta, so every controller connection and every tab may call it. Never throws: a zeta without the
 * feature, a refusal, or a failure can leave chats project-less. Inside an outer project, zeta puts the chats there
 * instead. Remember either readable id, but return an id only for a dedicated pages project, to run migration.
 */
export async function joinPagesProject(client: ZetaClient, root: string, wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))): Promise<string | null> {
  readableProjects.delete(client);
  if (!client.features.includes(PROJECT_INIT_FEATURE)) return null;
  for (let attempt = 0; ; attempt++) {
    try {
      const result = await client.request("project_init", { directory: root, name: PAGES_PROJECT_NAME }, { timeoutMs: TIMEOUT_MS }) as { data?: { project_id?: unknown } } | null;
      const id = result?.data?.project_id;
      if (typeof id !== "string") return null;
      readableProjects.set(client, id);
      return id;
    } catch (error) {
      const { code, data } = (error ?? {}) as { code?: unknown; data?: { reason?: unknown; detail?: unknown } };
      if (code === -32004 && attempt < BUSY_RETRIES_MS.length) { await wait(BUSY_RETRIES_MS[attempt]); continue; }
      const inside = data?.reason === "inside_project";
      if (inside && typeof data.detail === "string") readableProjects.set(client, data.detail);
      const line = inside
        ? `achilles chats join zeta project ${String(data.detail)}: it is registered on a folder that contains ${root}, so "${PAGES_PROJECT_NAME}" was not created`
        : `achilles chats stay outside a zeta project: project_init for ${root} failed (${data?.reason === "inside_git_repository" ? data.reason : typeof code === "number" ? code : "unknown"})`;
      warnOnce(line);
      return null;
    }
  }
}

/** The migration socket asks for nothing but a controller slot beside the tabs: without `resume_attach` zeta refuses a
 * session another tab holds, a parked one, and one with a running turn, so this socket never takes a session over. */
export const MIGRATION_FEATURES = ["multi_controller"];
const MIGRATION_TIMEOUT_MS = 10_000;
// -32014 session_controlled (another tab or a parked turn), -32004 busy (a running turn, or another zeta process)
const IN_USE = new Set([-32014, -32004]);
export type MoveResult = { moved: string[]; skipped: string[]; failed: string[] };
type Prepared = { sessions?: unknown; refused?: unknown; done?: unknown; not_configured?: unknown };

/** Asks the achilles server to back up and name the old chats; it answers `done` once none is left. `failed` names
 * chats this run could not move, so the server tries them last. */
async function prepareOnServer(projectId: string, failed?: string[]): Promise<Prepared> {
  const response = await fetch("/api/zeta/project-migration", {
    method: "POST", cache: "no-store", body: JSON.stringify(failed ? { project_id: projectId, failed } : { project_id: projectId }),
    headers: { ...shellHeaders(), "content-type": "application/json" },
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return await response.json() as Prepared;
}

let running: Promise<MoveResult | "done" | null> | null = null;

/**
 * Moves the chats that predate the pages project into it: zeta's `/project init` on each one, on its own short-lived
 * controller socket, after the server backed up every session's metadata. A chat in use is skipped and tried again on
 * a later connect. Never throws; one run at a time per page. `"done"`: nothing to move (or the server does not know
 * serve's zeta home), so the caller asks no more on this page load.
 */
export function moveOldChats(projectId: string, open: () => Promise<ZetaClient>, prepare = prepareOnServer): Promise<MoveResult | "done" | null> {
  running ??= moveOnce(projectId, open, prepare)
    .catch(() => { warnOnce(`achilles could not move old chats into zeta project ${projectId}`); return null; })
    .finally(() => { running = null; });
  return running;
}

async function moveOnce(projectId: string, open: () => Promise<ZetaClient>, prepare: typeof prepareOnServer): Promise<MoveResult | "done" | null> {
  const prepared = await prepare(projectId);
  if (prepared.done === true || typeof prepared.not_configured === "string") return "done";
  // this reason comes from the local backup preparation, not from a zeta RPC.
  if (typeof prepared.refused === "string") { warnOnce(`achilles old chats stay outside zeta project ${projectId}: ${prepared.refused}`); return null; }
  const ids = Array.isArray(prepared.sessions) ? prepared.sessions.filter((id): id is string => typeof id === "string") : [];
  if (!ids.length) return null;
  const client = await open();
  const result: MoveResult = { moved: [], skipped: [], failed: [] };
  try {
    for (const [index, id] of ids.entries()) {
      try {
        await client.request("resume", { session_id: id }, { timeoutMs: MIGRATION_TIMEOUT_MS });
      } catch (error) {
        const { code, kind } = (error ?? {}) as { code?: unknown; kind?: unknown };
        // the socket is gone: the rest wait for the next connect
        if (kind === "closed") { result.skipped.push(...ids.slice(index)); break; }
        if (IN_USE.has(code as number)) { result.skipped.push(id); continue; }
        result.failed.push(id);
        warnOnce(`achilles could not open old chat ${id} to move it into zeta project ${projectId}`);
        continue;
      }
      try {
        const out = await client.request("slash_run", { session_id: id, text: "/project init" }, { timeoutMs: MIGRATION_TIMEOUT_MS }) as { text?: unknown } | null;
        if (String(out?.text ?? "").includes(`(${projectId})`)) result.moved.push(id);
        else { result.failed.push(id); warnOnce(`achilles old chat ${id} did not join zeta project ${projectId}`); }
      } catch {
        result.failed.push(id);
        warnOnce(`achilles could not move old chat ${id} into zeta project ${projectId}`);
      }
    }
  } finally {
    // gives the last session back; a close error must not hide what happened above
    try { client.close(); } catch { console.warn("achilles migration socket did not close"); }
  }
  if (result.moved.length) console.info(`achilles moved ${result.moved.length} old chats into zeta project ${projectId}${result.skipped.length ? `; ${result.skipped.length} in use, tried again on a later connect` : ""}`);
  // the server tries these last, so a chat that always fails cannot hold back the rest
  if (result.failed.length) await prepare(projectId, result.failed);
  // nothing left: the server writes its done marker, so later connects make no zeta call
  else if (!result.skipped.length) await prepare(projectId);
  return result;
}
