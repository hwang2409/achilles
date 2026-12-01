import { mkdir, readdir, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { createClient, webSocketTransport } from "../apps/web/node_modules/@fulcrum/zeta/dist/index.js";
import { PAGES_PROJECT_NAME } from "../apps/web/src/zeta/project";
import { closeAfter } from "./gate-diagnostics";

type Row = { project_id?: unknown; name?: unknown };

// before achilles starts and before any project exists: a page chat zeta keeps project-less, as every chat was before A-1
export async function seedOldChat(discovery: { port: number; controller_token: string }, achillesHome: string, pageId: string) {
  const workspace = join(achillesHome, "pages", pageId, "workspace");
  await mkdir(workspace, { recursive: true, mode: 0o700 });
  const client = createClient(await webSocketTransport(`ws://127.0.0.1:${discovery.port}`, ["zeta.v1", `zeta.bearer.${discovery.controller_token}`]));
  return await closeAfter("old chat: client", async () => {
    await client.hello(["multi_controller", "session_cwd", "state_read_v1"], "controller");
    const session = (await client.request("new_session", { cwd: workspace }) as { session?: { session_id?: unknown; project_id?: unknown } }).session;
    if (typeof session?.session_id !== "string" || session.project_id != null) throw new Error(`old chat was not created project-less: ${JSON.stringify(session?.project_id)}`);
    // switch away, so zeta closes the old chat now instead of holding it for this socket's reconnect grace
    await client.request("new_session", {});
    // zeta's controller close is asynchronous; wait for the observable session state before migration resumes it.
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const state = (await client.request("state_session", { session_id: session.session_id, collection: "attention" }) as { session?: { resident?: unknown; controlled_by?: unknown; status?: unknown } }).session;
      if ((state?.status === "idle" || state?.status === "inactive") && state.resident !== true && state.controlled_by == null) return session.session_id;
      await Bun.sleep(100);
    }
    throw new Error(`old chat ${session.session_id} stayed controlled or resident after 10 s`);
    return session.session_id;
  }, () => client.close());
}

// the first tab moves the old chat in the background; wait for the server's done marker before the gates that count a
// tab's sockets, so no later tab opens a migration socket
export async function awaitOldChatMoved(browser: { newPage(): Promise<{ goto(url: string): Promise<unknown>; close(): Promise<void> }> }, origin: string, achillesHome: string) {
  const marker = join(achillesHome, "backups", "project-migration-done.json");
  const tab = await browser.newPage();
  await closeAfter("old chat: tab", async () => {
    await tab.goto(origin);
    for (let waited = 0; !await Bun.file(marker).exists(); waited += 100) {
      if (waited > 60_000) throw new Error(`the first tab did not move the old chat: no ${marker} after 60 s`);
      await Bun.sleep(100);
    }
  }, () => tab.close());
}

// every tab that connected as controller (across achilles restarts) called project_init for the pages root:
// zeta must hold exactly one project, and a page chat the browser created must belong to it.
export async function gatePagesProject(discovery: { port: number; controller_token: string }, achillesHome: string, chatId: string, oldChatId: string) {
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
    // the old chat moved before the other gates ran (awaitOldChatMoved)
    const old = (await client.request("state_session", { session_id: oldChatId, collection: "attention" }) as { session?: { project_id?: unknown } }).session;
    if (old?.project_id !== projectId) throw new Error(`old page chat ${oldChatId} is in project ${JSON.stringify(old?.project_id)}, not ${projectId}`);
    const backups = join(achillesHome, "backups");
    const entries = (await readdir(backups)).sort();
    const folder = entries.find((name) => name.startsWith("pre-project-migration-"));
    if (!folder || JSON.stringify(entries) !== JSON.stringify([folder, "project-migration-done.json"].sort()))
      throw new Error(`expected one backup folder and the done marker in ${backups}, got ${JSON.stringify(entries)}`);
    const files = await readdir(join(backups, folder));
    if (JSON.stringify(files) !== JSON.stringify([`${oldChatId}.meta.json`])) throw new Error(`backup holds ${JSON.stringify(files)}, not only the old chat's metadata`);
    const saved = JSON.parse(await readFile(join(backups, folder, files[0]!), "utf8")) as { session_id?: unknown; project_id?: unknown };
    if (saved.session_id !== oldChatId || saved.project_id !== null) throw new Error("the backup is not the old chat's metadata from before the move");
    console.log(`pages project: one zeta project "${PAGES_PROJECT_NAME}" at the pages root after restarts; page chat ${chatId} belongs to it; old chat ${oldChatId} moved in, backed up once in ${folder}`);
  }, () => client.close());
}
