import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { createClient, webSocketTransport } from "../apps/web/node_modules/@fulcrum/zeta/dist/index.js";
import { PAGES_PROJECT_NAME } from "../apps/web/src/zeta/project";
import { closeAfter } from "./gate-diagnostics";

type Row = { project_id?: unknown; name?: unknown };

// every tab that connected as controller (across achilles restarts) called project_init for the pages root:
// zeta must hold exactly one project, and a page chat the browser created must belong to it.
export async function gatePagesProject(discovery: { port: number; controller_token: string }, achillesHome: string, chatId: string) {
  const root = await realpath(join(achillesHome, "pages"));
  const client = createClient(await webSocketTransport(`ws://127.0.0.1:${discovery.port}`, ["zeta.v1", `zeta.bearer.${discovery.controller_token}`]));
  await closeAfter("pages project: client", async () => {
    await client.hello(["multi_controller", "state_read_v1", "project_init_v1"], "controller");
    const projects = (await client.request("state_projects", { limit: 200 }) as { items?: Row[] }).items ?? [];
    if (projects.length !== 1 || projects[0]!.name !== PAGES_PROJECT_NAME)
      throw new Error(`expected exactly one zeta project "${PAGES_PROJECT_NAME}" after restarts, got ${JSON.stringify(projects.map((row) => row.name))}`);
    const projectId = projects[0]!.project_id;
    // the same call again names the same project at the pages root and creates nothing
    const again = (await client.request("project_init", { directory: root, name: PAGES_PROJECT_NAME }) as { data?: { project_id?: unknown; root?: unknown; created?: unknown } }).data;
    if (again?.project_id !== projectId || again.root !== root || again.created !== false)
      throw new Error(`project_init for ${root} did not return the existing project: ${JSON.stringify(again)}`);
    const session = (await client.request("state_session", { session_id: chatId, collection: "attention" }) as { session?: { project_id?: unknown } }).session;
    if (session?.project_id !== projectId) throw new Error(`page chat ${chatId} is in project ${JSON.stringify(session?.project_id)}, not ${projectId}`);
    console.log(`pages project: one zeta project "${PAGES_PROJECT_NAME}" at the pages root after restarts; page chat ${chatId} belongs to it`);
  }, () => client.close());
}
