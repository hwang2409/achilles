import type { ZetaClient } from "@fulcrum/zeta";

export const PROJECT_INIT_FEATURE = "project_init_v1";
export const PAGES_PROJECT_NAME = "achilles pages";
/** zeta answers -32004 while another process writes its project registry; the call is safe to repeat. */
const BUSY_RETRIES_MS = [100, 300, 900];
const TIMEOUT_MS = 5_000;

// one line per distinct problem per page load, not one per reconnect
const logged = new Set<string>();

/**
 * Registers the pages root (every page workspace sits below it) as one zeta directory project, so each new chat joins
 * it. Idempotent in zeta, so every controller connection and every tab may call it. Never throws: a zeta without the
 * feature, a refusal (a git repo, a home folder, inside another project), or a failure leaves chats project-less, as
 * before, with one console line. Inside an outer project, zeta puts the chats in that project instead.
 */
export async function joinPagesProject(client: ZetaClient, root: string, wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))): Promise<string | null> {
  if (!client.features.includes(PROJECT_INIT_FEATURE)) return null;
  for (let attempt = 0; ; attempt++) {
    try {
      const result = await client.request("project_init", { directory: root, name: PAGES_PROJECT_NAME }, { timeoutMs: TIMEOUT_MS }) as { data?: { project_id?: unknown } } | null;
      const id = result?.data?.project_id;
      return typeof id === "string" ? id : null;
    } catch (error) {
      const { code, data } = (error ?? {}) as { code?: unknown; data?: { reason?: unknown; detail?: unknown } };
      if (code === -32004 && attempt < BUSY_RETRIES_MS.length) { await wait(BUSY_RETRIES_MS[attempt]); continue; }
      // a project registered on a folder above the pages root already holds every page chat (zeta picks the closest one)
      const line = data?.reason === "inside_project"
        ? `achilles chats join zeta project ${String(data.detail)}: it is registered on a folder that contains ${root}, so "${PAGES_PROJECT_NAME}" was not created`
        : `achilles chats stay outside a zeta project: project_init for ${root} failed (${String(data?.reason ?? code ?? error)})`;
      if (!logged.has(line)) console.warn(line);
      logged.add(line);
      return null;
    }
  }
}
