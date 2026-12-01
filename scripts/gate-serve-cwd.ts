import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createClient, webSocketTransport } from "../apps/web/node_modules/@fulcrum/zeta/dist/index.js";
import { moveOldChats, PAGES_PROJECT_NAME } from "../apps/web/src/zeta/project";
import { registerPagesProject } from "./dev";
import { seedOldChat } from "./gate-pages-project";
import { closeAfter } from "./gate-diagnostics";
import { assertServeAtPagesRoot } from "./serveRoot";
import { zetaEnv } from "./zetaEnv";

// zeta #1671 (open): when serve's launch scope is None and a project_init registers the project that contains serve's
// cwd, the scope becomes that project once. turn this on when zeta.rev reaches #1671: the first run then needs neither
// the pre-registration in scripts/dev.ts nor a restart. off: the pinned zeta fixes the scope at start only.
export const ZETA_RESCOPES_ON_PROJECT_INIT = false;

type Discovery = { pid: number; port: number; controller_token: string };
type Client = ReturnType<typeof createClient>;
const FEATURES = ["multi_controller", "session_cwd", "resume_attach", "state_read_v1", "project_init_v1", "session_history_read_v1", "list_sessions_paging", "delivery_id"];
const GRACE_SECONDS = 1;

async function connect(discovery: Discovery): Promise<Client> {
  const client = createClient(await webSocketTransport(`ws://127.0.0.1:${discovery.port}`, ["zeta.v1", `zeta.bearer.${discovery.controller_token}`]));
  await client.hello(FEATURES, "controller");
  return client;
}
const using = async <T>(label: string, discovery: Discovery, work: (client: Client) => Promise<T>) => {
  const client = await connect(discovery);
  return await closeAfter(label, () => work(client), () => client.close());
};

// the session reader's call: a controller with no attached chat reads a chat by id
const readById = (client: Client, id: string) => client.request("session_history_read", { session_id: id, limit: 50 }, { timeoutMs: 15_000 });
const reason = (error: unknown) => (error as { data?: { reason?: unknown }; message?: unknown })?.data?.reason ?? (error as { message?: unknown })?.message;

async function untilRead(discovery: Discovery, id: string, text: string) {
  for (let waited = 0; ; waited += 200) {
    const page = await using("serve cwd: reader", discovery, (client) => readById(client, id))
      .catch((error) => { throw new Error(`serve cwd: session_history_read ${id} with no attached chat failed: ${String(reason(error))}`); });
    if (JSON.stringify(page).includes(text)) return;
    if (waited > 20_000) throw new Error(`serve cwd: chat ${id} never showed ${JSON.stringify(text)}: ${JSON.stringify(page).slice(0, 500)}`);
    await Bun.sleep(200);
  }
}

async function listIds(client: Client): Promise<string[]> {
  const result = await client.request("list_sessions", { limit: 200 }) as { sessions?: { session_id?: string }[] };
  return (result.sessions ?? []).map((row) => String(row.session_id)).sort();
}

/**
 * The launcher's zeta serve on a fresh pair of homes, with the scripted provider (no model calls):
 * 1. the old launcher (serve cwd = zeta home) makes a project-less page chat and a chat in another project;
 * 2. the new launcher (scripts/dev.ts registerPagesProject, then serve cwd = the pages root) starts; the page's
 *    project_init finds the pages project and the old chat moves in (the page's moveOldChats);
 * 3. with no attached chat, the moved chat and a new page chat read by id; the other project's chat stays
 *    session_not_found (zeta's launch-scope boundary); resume after the reconnect grace and send work on both;
 *    the chat list is the same before and after the move.
 */
export async function gateServeCwd(zetaCheckout: string, start: (args: string[], env: NodeJS.ProcessEnv, cwd: string) => ChildProcess, stop: (child: ChildProcess) => Promise<void>, base: string) {
  const zetaHome = join(base, "zeta-home");
  const achillesHome = join(base, "achilles-home");
  const discoveryPath = join(achillesHome, "run/serve.json");
  await mkdir(join(achillesHome, "run"), { recursive: true, mode: 0o700 });
  await mkdir(zetaHome, { recursive: true, mode: 0o700 });
  const env = zetaEnv({ ...process.env, ZETA_TOOL_SUBPROCESS: undefined, ZETA_HOME: zetaHome, ZETA_ACCOUNT_HOME: zetaHome, ACHILLES_HOME: achillesHome, ZETA_TEST_SCRIPTED_PROVIDER: "1", ZETA_ALLOW_API_KEY: "0" }, { tempRoot: base });
  const executable = resolve(zetaCheckout, ".venv/bin/zeta");
  const serve = async (cwd: string) => {
    await rm(discoveryPath, { force: true });
    const child = start([executable, "serve", "--port", "0", "--ws", "0", "--ws-discovery", discoveryPath, "--ws-origin", "http://127.0.0.1:1", "--provider", "claude", "--approval-reconnect-grace", String(GRACE_SECONDS)], zetaEnv(env, { tempRoot: base }), cwd);
    for (let waited = 0; !await Bun.file(discoveryPath).exists(); waited += 100) {
      if (child.exitCode !== null || waited > 30_000) throw new Error(`serve cwd: zeta serve in ${cwd} did not start`);
      await Bun.sleep(100);
    }
    return { child, discovery: JSON.parse(await readFile(discoveryPath, "utf8")) as Discovery };
  };

  // 1. the old launcher: a project-less page chat (as before A-1) and a chat in a project of its own
  const other = join(base, "other-project");
  await mkdir(other, { recursive: true });
  if (Bun.spawnSync([executable, "project", "init", other, "--name", "other", "--scope", "directory"], { env: zetaEnv(env, { tempRoot: base }), stdout: "ignore", stderr: "pipe" }).exitCode !== 0) throw new Error("serve cwd: could not register the other project");
  const old = await serve(zetaHome);
  let oldChat: string, otherChat: string, before: string[];
  try {
    oldChat = await seedOldChat(old.discovery, achillesHome, "old-page");
    otherChat = await using("serve cwd: other chat", old.discovery, async (client) => {
      const session = (await client.request("new_session", { cwd: other }) as { session?: { session_id?: string; project_id?: unknown } }).session;
      if (!session?.session_id || session.project_id == null) throw new Error(`serve cwd: the other chat has no project: ${JSON.stringify(session)}`);
      await client.request("new_session", {});
      return session.session_id;
    });
    before = await using("serve cwd: list", old.discovery, listIds);
  } finally { await stop(old.child); }

  // 2. the new launcher
  const pagesRoot = await realpath(join(achillesHome, "pages"));
  if (!ZETA_RESCOPES_ON_PROJECT_INIT) registerPagesProject(executable, pagesRoot, env, { tempRoot: base });
  const fresh = await serve(pagesRoot);
  try {
    const projectId = await using("serve cwd: project_init", fresh.discovery, async (client) => {
      const data = (await client.request("project_init", { directory: pagesRoot, name: PAGES_PROJECT_NAME }) as { data?: { project_id?: string; created?: boolean; name?: string } }).data;
      // pre-registered today, so the page's call finds it; after #1671 the page's call makes it
      if (!data?.project_id || data.created !== ZETA_RESCOPES_ON_PROJECT_INIT || data.name !== PAGES_PROJECT_NAME) throw new Error(`serve cwd: unexpected project_init result ${JSON.stringify(data)}`);
      return data.project_id;
    });
    // with zeta #1671 only a project rooted exactly at serve's cwd can become its launch project
    await assertServeAtPagesRoot(fresh.discovery);
    const moved = await moveOldChats(projectId, () => connect(fresh.discovery), async () => ({ sessions: [oldChat] }));
    if (moved === null || moved === "done" || JSON.stringify(moved.moved) !== JSON.stringify([oldChat])) throw new Error(`serve cwd: the old chat did not move: ${JSON.stringify(moved)}`);
    const after = await using("serve cwd: list", fresh.discovery, listIds);
    if (JSON.stringify(after) !== JSON.stringify(before)) throw new Error(`serve cwd: the chat list changed in the move: ${JSON.stringify(before)} -> ${JSON.stringify(after)}`);

    // 3. a new page chat with one turn, then reads by id from a controller with no attached chat
    const workspace = join(achillesHome, "pages", "new-page", "workspace");
    await mkdir(workspace, { recursive: true, mode: 0o700 });
    const newChat = await using("serve cwd: new chat", fresh.discovery, async (client) => {
      const session = (await client.request("new_session", { cwd: workspace }) as { session?: { session_id?: string; project_id?: unknown } }).session;
      if (!session?.session_id || session.project_id !== projectId) throw new Error(`serve cwd: the new page chat is not in ${projectId}: ${JSON.stringify(session)}`);
      await client.request("send", { session_id: session.session_id, text: "first turn", delivery_id: crypto.randomUUID() });
      // the turn ends with its controller: stay attached until the reply is stored
      await untilRead(fresh.discovery, session.session_id, "you said: first turn");
      return session.session_id;
    });
    await using("serve cwd: reader", fresh.discovery, async (client) => {
      await readById(client, oldChat);
      const refused = await readById(client, otherChat).then(() => null, (error) => error);
      if (reason(refused) !== "session_out_of_scope") throw new Error(`serve cwd: the other project's chat was not refused with session_out_of_scope: ${JSON.stringify(reason(refused))}`);
    });
    // resume after the reconnect grace, then send, on the moved chat and the new chat
    await Bun.sleep((GRACE_SECONDS + 1) * 1000);
    for (const [id, text] of [[oldChat, "moved resumed"], [newChat, "new resumed"]] as const) {
      await using("serve cwd: resume", fresh.discovery, async (client) => {
        await client.request("resume", { session_id: id });
        await client.request("send", { session_id: id, text, delivery_id: crypto.randomUUID() });
        await untilRead(fresh.discovery, id, `you said: ${text}`);
      });
    }
    console.log(`serve cwd: serve started in the pages root reads its chats by id (moved ${oldChat}, new ${newChat}); other project's ${otherChat} stays session_out_of_scope; resume after grace and send work${ZETA_RESCOPES_ON_PROJECT_INIT ? " (no pre-registration, zeta #1671)" : ""}`);
  } finally { await stop(fresh.child); }
}

if (import.meta.main) {
  const zeta = resolve(process.env.ZETA_CHECKOUT ?? ".cache/zeta");
  const base = await mkdtemp(join(tmpdir(), "achilles-serve-cwd-"));
  const children: ChildProcess[] = [];
  const start = (args: string[], env: NodeJS.ProcessEnv, cwd: string) => {
    const child = spawn(args[0]!, args.slice(1), { cwd, env, stdio: ["ignore", "inherit", "inherit"] });
    children.push(child);
    return child;
  };
  const stop = async (child: ChildProcess) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise((done) => child.once("exit", done));
    child.kill("SIGTERM");
    await Promise.race([exited, Bun.sleep(15_000).then(() => { throw new Error("serve cwd: zeta serve did not exit"); })]);
  };
  try { await gateServeCwd(zeta, start, stop, base); }
  finally { for (const child of children) await stop(child).catch(() => child.kill("SIGKILL")); await rm(base, { recursive: true, force: true }); }
}
