import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, openSync } from "node:fs";
import { chmod, mkdir, open, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { dirname, resolve } from "node:path";
import { dockerEnv } from "./dockerEnv";
import { PAGES_PROJECT } from "./serveRoot";
import { zetaEnv, type ZetaHomes } from "./zetaEnv";

export const root = resolve(process.env.ACHILLES_ROOT ?? new URL("..", import.meta.url).pathname);
export const port = Number(process.env.PORT ?? 5191);
const home = resolve(process.env.ZETA_HOME ?? `${process.env.HOME}/.zeta`);
const achillesHome = resolve(process.env.ACHILLES_HOME ?? `${process.env.HOME}/.local/share/achilles`);
const cache = resolve(root, ".cache/dev");
// every page workspace sits below it; the owned serve starts here so its launch project is "achilles pages"
const pagesRoot = resolve(achillesHome, "pages");

type Discovery = { pid: number; port: number; origins: string[]; observer_token?: string };
export type ServeDecision = { kind: "reuse"; document: Discovery; origin: string } | { kind: "start" } | { kind: "origin-missing"; command: string };
export type ProcessIdentity = { pid: number; started: string; command: string };
type AchillesState = ProcessIdentity & { stamp: string };
// agentShell: make dev started this serve with ZETA_TOOL_SUBPROCESS set; a state from before the field reads as false
type ZetaServeState = ProcessIdentity & { executable: string; pin: string; cwd?: string; agentShell?: boolean };
export type AchillesDecision = { kind: "start" } | { kind: "restart"; saved: AchillesState } | { kind: "reuse" } | { kind: "foreign"; pid: number };
type McpConfig = { transport?: string; url?: string };
export type McpDecision = { kind: "add" } | { kind: "unchanged" } | { kind: "different"; command: string };

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

export function serveDecision(document: unknown, requestedOrigin: string, command: string | null): ServeDecision {
  if (!document || typeof document !== "object") return { kind: "start" };
  const value = document as Partial<Discovery>;
  if (!Number.isInteger(value.pid) || !Number.isInteger(value.port) || !Array.isArray(value.origins) || !command || !/(^|[\/\s])zeta\s+serve(?:\s|$)/.test(command)) return { kind: "start" };
  const origins = value.origins.filter((item): item is string => typeof item === "string");
  const alternate = requestedOrigin.replace("127.0.0.1", "localhost");
  const allowed = [alternate, requestedOrigin].find((origin) => origins.includes(origin));
  if (allowed) return { kind: "reuse", document: value as Discovery, origin: allowed };
  return { kind: "origin-missing", command: `${command} --ws-origin ${shellQuote(requestedOrigin)} --ws-origin ${shellQuote(alternate)}` };
}

export function mcpUrl(port: number): string {
  return `http://127.0.0.1:${port}/mcp/`;
}

export function mcpDecision(current: McpConfig | null, url: string, executable = "zeta"): McpDecision {
  if (current === null) return { kind: "add" };
  if (current.transport === "streamable-http" && current.url === url) return { kind: "unchanged" };
  const command = shellQuote(executable);
  return { kind: "different", command: `${command} mcp remove achilles --scope user && ${command} mcp add --scope user --url ${shellQuote(url)} achilles` };
}

export function ownedProcessMatches(saved: ProcessIdentity, current: ProcessIdentity | null): boolean {
  return current !== null && saved.pid === current.pid && saved.started === current.started && saved.command === current.command;
}

export function achillesDecision(saved: AchillesState | null, current: ProcessIdentity | null, stamp: string, portPid: number | null): AchillesDecision {
  if (saved && ownedProcessMatches(saved, current)) return saved.stamp === stamp ? { kind: "reuse" } : { kind: "restart", saved };
  if (current) return { kind: "foreign", pid: current.pid };
  if (portPid) return { kind: "foreign", pid: portPid };
  return { kind: "start" };
}

function run(args: string[], cwd = root, capture = false, env: NodeJS.ProcessEnv = process.env) {
  const result = Bun.spawnSync(args, { cwd, stdout: capture ? "pipe" : "inherit", stderr: capture ? "pipe" : "inherit", env: { ...env, PWD: cwd } });
  if (result.exitCode !== 0) throw new Error(`${args.join(" ")} failed${capture ? `: ${result.stderr.toString().trim()}` : ""}`);
  return capture ? result.stdout.toString() : "";
}
export async function processIdentity(pid: number): Promise<ProcessIdentity | null> {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const started = Bun.spawnSync(["ps", "-p", String(pid), "-o", "lstart="]);
  const command = Bun.spawnSync(["ps", "-o", "args=", "-p", String(pid)]);
  if (started.exitCode || command.exitCode) return null;
  return { pid, started: started.stdout.toString().trim(), command: command.stdout.toString().trim() };
}
async function readDiscovery(path: string): Promise<unknown> {
  try { return JSON.parse(await readFile(path, "utf8")); } catch { return null; }
}
async function digest(paths: string[]) {
  const hash = createHash("sha256");
  for (const path of paths.sort()) { hash.update(path); hash.update(await readFile(path)); }
  return hash.digest("hex");
}
async function filesUnder(dir: string): Promise<string[]> {
  const results: string[] = [];
  for await (const entry of new Bun.Glob("**/*").scan({ cwd: dir, onlyFiles: true, dot: true })) {
    if (!entry.includes("node_modules/") && !entry.includes("dist/") && !entry.endsWith(".tsbuildinfo")) results.push(resolve(dir, entry));
  }
  return results;
}
async function ensureFulcrum() {
  const fulcrum = resolve(root, ".cache/fulcrum");
  const pin = (await readFile(resolve(root, "fulcrum.rev"), "utf8")).trim();
  if (!existsSync(resolve(fulcrum, ".git"))) { await mkdir(dirname(fulcrum), { recursive: true }); run(["git", "clone", "https://github.com/hwang2409/fulcrum", fulcrum]); }
  run(["git", "-C", fulcrum, "checkout", "--detach", pin]);
  const stamp = resolve(root, ".cache/fulcrum-build.stamp");
  const tracked = run(["git", "-C", fulcrum, "ls-files", "packages"], root, true).trim().split("\n").filter(Boolean).map((path) => resolve(fulcrum, path));
  const sourceHash = await digest([resolve(root, "fulcrum.rev"), ...tracked]);
  let old = ""; try { old = await readFile(stamp, "utf8"); } catch {}
  if (old !== sourceHash) {
    run(["bun", "install", "--frozen-lockfile"], fulcrum);
    process.env.FULCRUM_DIR = fulcrum;
    run(["bun", "run", "scripts/fulcrum.ts", "--build-vendor"], root);
    await writeFile(stamp, sourceHash);
  } else console.log("fulcrum build unchanged");
  return stamp;
}
async function webDepsStamp() {
  const app = resolve(root, "apps/web");
  const vendor = resolve(root, "vendor/fulcrum");
  const tarballs: string[] = [];
  if (existsSync(vendor)) for await (const entry of new Bun.Glob("*.tgz").scan({ cwd: vendor })) tarballs.push(resolve(vendor, entry));
  return await digest([resolve(app, "package.json"), resolve(app, "bun.lock"), ...tarballs]);
}
export function webInstallDecision(previous: string | null, stamp: string): "install" | "skip" {
  return previous === stamp ? "skip" : "install";
}
async function ensureWebDependencies() {
  const stampFile = resolve(root, ".cache/web-deps.stamp");
  const stamp = await webDepsStamp();
  let previous: string | null = null;
  try { previous = (await readFile(stampFile, "utf8")).trim(); } catch {}
  if (webInstallDecision(previous, stamp) === "skip") { console.log("web deps unchanged"); return; }
  process.env.FULCRUM_DIR = resolve(root, ".cache/fulcrum");
  run(["bun", "run", "scripts/fulcrum.ts", "--install-web"], root);
  await writeFile(stampFile, stamp);
}
async function freePort() {
  return await new Promise<number>((ok, fail) => { const server = createServer(); server.once("error", fail); server.listen(0, "127.0.0.1", () => { const value = (server.address() as any).port; server.close(() => ok(value)); }); });
}
async function backupOnce(file: string) {
  if (!existsSync(file)) return;
  const backup = `${file}.achilles-backup`;
  let output;
  try { output = await open(backup, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600); } catch (error: any) { if (error.code === "EEXIST") return; throw error; }
  try { await output.writeFile(await readFile(file)); await output.sync(); } finally { await output.close(); }
}
export function zetaExecutable(): string {
  return process.env.ACHILLES_USE_PATH_ZETA === "1" ? Bun.which("zeta") ?? "zeta" : resolve(root, ".cache/zeta/.venv/bin/zeta");
}
export function toolSubprocessWarning(env: Record<string, string | undefined>): string | null {
  if (!env.ZETA_TOOL_SUBPROCESS) return null;
  return "warning: this shell was started by an agent (ZETA_TOOL_SUBPROCESS is set). zeta will refuse project memory changes from the browser. start `make dev` from your own terminal to allow them.";
}
const AGENT_SERVE_RESTARTED = "restarted zeta because an agent had started it; memory changes from the browser now work.";
const AGENT_SERVE_BUSY = "zeta is still doing work in a chat, so make dev kept the agent-started zeta; memory changes stay blocked until it is restarted.";
const SERVE_WORK_READS = 50;
/**
 * True when stopping the serve behind `document` would cut work: a chat with a running turn or a pending approval,
 * or a live child agent or running background task of an idle chat (zeta does not resume background tasks after a restart).
 * Throws when zeta does not answer, or when there is more to read than `SERVE_WORK_READS` requests.
 */
export async function serveHoldsWork(document: Discovery, timeoutMs = 5_000): Promise<boolean> {
  const socket = new WebSocket(`ws://127.0.0.1:${document.port}/`, ["zeta.v1", `zeta.bearer.${document.observer_token}`]);
  let nextId = 1;
  const pending = new Map<number, { ok: (value: any) => void; fail: (error: Error) => void }>();
  const failAll = (error: Error) => { for (const waiter of pending.values()) waiter.fail(error); pending.clear(); };
  socket.onmessage = (message) => {
    let value: { id?: number; result?: unknown; error?: { message?: string } };
    try { value = JSON.parse(String(message.data)); } catch { return; }
    const waiter = value.id === undefined ? undefined : pending.get(value.id); if (!waiter) return;
    pending.delete(value.id!);
    if (value.error) waiter.fail(new Error(value.error.message ?? "zeta rpc error")); else waiter.ok(value.result);
  };
  socket.onclose = () => failAll(new Error("zeta websocket closed"));
  const request = (method: string, params: Record<string, unknown>) => new Promise<any>((ok, fail) => {
    if (nextId > SERVE_WORK_READS) { fail(new Error("zeta has too many chats to check")); return; }
    const id = nextId++; pending.set(id, { ok, fail }); socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
  });
  /** Yields every item of a paged state read. */
  async function* items(method: string, params: Record<string, unknown>) {
    let cursor: string | undefined;
    do {
      const page = await request(method, { ...params, limit: 200, ...(cursor ? { cursor } : {}) });
      yield* (page?.items ?? []) as Record<string, any>[];
      cursor = page?.next_cursor ?? undefined;
    } while (cursor);
  }
  const anyRunning = async (sessionId: string, collection: string) => {
    for await (const row of items("state_session", { session_id: sessionId, collection })) {
      // An explicit-finish child stays live while idle and waiting for follow-up.
      if (row.status === "running" || row.status === "waiting" || (collection === "agents" && row.status === "idle")) return true;
    }
    return false;
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      (async () => {
        await new Promise<void>((ok, fail) => { socket.onopen = () => ok(); socket.onerror = () => fail(new Error("zeta websocket failed")); });
        await request("hello", { protocol_version: "1.1", client_version: "1.1", features: ["serve_observers", "state_read_v1"], role: "observer" });
        for await (const chat of items("state_sessions", {})) {
          if (chat.status === "running" || chat.status === "approval") return true;
          // a chat's status reads idle while its background agents or tasks still run, so read those too
          if (chat.child_count > 0 && await anyRunning(chat.session_id, "agents")) return true;
          if (chat.background_count > 0 && await anyRunning(chat.session_id, "background_tasks")) return true;
        }
        return false;
      })(),
      new Promise<never>((_, fail) => { timer = setTimeout(() => fail(new Error("zeta did not answer in time")), timeoutMs); }),
    ]);
  } finally { clearTimeout(timer); socket.close(); }
}
/** True when make dev must keep the agent-started serve: zeta holds work, or cannot say. Prints why it keeps it. */
async function keepAgentServe(document: Discovery): Promise<boolean> {
  try {
    const busy = await serveHoldsWork(document);
    if (busy) console.log(AGENT_SERVE_BUSY);
    return busy;
  } catch (error) {
    console.log(`make dev kept the agent-started zeta because it could not check for work in a chat (${error instanceof Error ? error.message : error}); memory changes stay blocked until it is restarted.`);
    return true;
  }
}
export function zetaCacheError(status: string): string | null {
  return status ? ".cache/zeta has local changes; make dev will not change it" : null;
}

async function ensureMcp(url: string, executable: string) {
  const file = resolve(home, "mcp.json");
  let current: McpConfig | null = null;
  const shown = Bun.spawnSync([executable, "mcp", "show", "achilles", "--scope", "user", "--json"], { cwd: home, env: zetaEnv({ ...process.env, PWD: home, ZETA_HOME: home }, { realHome: true }) });
  if (shown.exitCode === 0) {
    try { current = JSON.parse(shown.stdout.toString()).config; } catch { throw new Error("zeta mcp show returned invalid JSON"); }
  } else if (!`${shown.stdout.toString()}${shown.stderr.toString()}`.includes("unknown MCP server: achilles")) {
    throw new Error(`zeta mcp show failed: ${shown.stdout.toString().trim() || shown.stderr.toString().trim()}`);
  }
  const decision = mcpDecision(current, url, executable);
  if (decision.kind === "unchanged") { console.log("mcp.json: unchanged"); return; }
  if (decision.kind === "different") throw new Error(`mcp.json: achilles differs; fix it with: ${decision.command}`);
  await mkdir(dirname(file), { recursive: true }); await backupOnce(file);
  run([executable, "mcp", "add", "--scope", "user", "--url", url, "achilles"], home, false, zetaEnv({ ...process.env, ZETA_HOME: home }, { realHome: true }));
  console.log("mcp.json: changed");
}
/** One fresh log per start: a single fd shared by stdout and stderr, so the streams interleave instead of overwriting. */
function openLog(path: string) {
  return openSync(path, "w");
}
async function tail(path: string) {
  try { return (await readFile(path, "utf8")).trim().split("\n").slice(-8).join("\n"); } catch { return ""; }
}
async function waitForSpawnedServe(path: string, pid: number, ws: number) {
  for (let i = 0; i < 150; i++) {
    const value = await readDiscovery(path) as Partial<Discovery> | null;
    if (value?.pid === pid && value.port === ws) return;
    await Bun.sleep(100);
  }
  throw new Error("timed out waiting for zeta serve discovery");
}
/**
 * zeta fixes a serve's read scope (its launch project) when it starts, from its cwd, and only finds projects that
 * already exist. on a fresh home the page's project_init comes after the start, so register the pages project first,
 * with zeta's own `project init` (the same project the page's project_init makes; the page's call then finds it).
 * a pages root inside a git checkout is left to zeta's git rules, as the page's project_init refuses it.
 */
export function registerPagesProject(executable: string, directory: string, env: NodeJS.ProcessEnv, homes: ZetaHomes): void {
  const homeEnv = zetaEnv({ ...env, PWD: directory }, homes);
  if (Bun.spawnSync(["git", "-C", directory, "rev-parse", "--is-inside-work-tree"], { env: homeEnv, stdout: "ignore", stderr: "ignore" }).exitCode === 0) return;
  const result = Bun.spawnSync([executable, "project", "init", directory, "--name", PAGES_PROJECT, "--scope", "directory"], { cwd: directory, env: zetaEnv(homeEnv, homes), stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(`zeta project init ${directory} failed; fix it and retry make dev: ${`${result.stderr}${result.stdout}`.trim()}`);
}
async function attachServe(discovery: string, requestedOrigin: string): Promise<{ origin: string; discovery: string }> {
  const document = await readDiscovery(discovery) as Partial<Discovery> | null;
  const identity = document?.pid ? await processIdentity(document.pid) : null;
  const decision = serveDecision(document, requestedOrigin, identity?.command ?? null);
  if (decision.kind === "reuse") { console.log(`attached to zeta serve on port ${decision.document.port}`); return { origin: decision.origin, discovery }; }
  if (decision.kind === "origin-missing") throw new Error(`attached zeta serve does not allow ${requestedOrigin}; restart it with: ${decision.command}`);
  throw new Error(`ACHILLES_ZETA_DISCOVERY does not name a live zeta serve: ${discovery}`);
}
async function chooseOwnedServe(discovery: string, requestedOrigin: string, executable: string, pin: string): Promise<{ origin: string; discovery: string }> {
  let saved: ZetaServeState | null = null;
  try { saved = JSON.parse(await readFile(resolve(cache, "zeta-serve.json"), "utf8")); } catch {}
  const savedIdentity = saved ? await processIdentity(saved.pid) : null;
  const document = await readDiscovery(discovery) as Partial<Discovery> | null;
  const discoveryIdentity = document?.pid === saved?.pid ? savedIdentity : document?.pid ? await processIdentity(document.pid) : null;
  const decision = serveDecision(document, requestedOrigin, discoveryIdentity?.command ?? null);
  const owned = saved !== null && ownedProcessMatches(saved, savedIdentity);
  // a serve from before the pages-root cwd (no `cwd`) is project-less: replace it
  const reusable = owned && saved?.executable === executable && saved?.pin === pin && saved?.cwd === pagesRoot && document?.pid === saved?.pid;
  // zeta refuses memory writes while its serve has ZETA_TOOL_SUBPROCESS, so a user shell replaces an agent-started serve
  const replacingAgentServe = reusable && decision.kind === "reuse" && saved?.agentShell === true && !process.env.ZETA_TOOL_SUBPROCESS;
  if (reusable && decision.kind === "reuse" && (!replacingAgentServe || await keepAgentServe(decision.document))) {
    console.log(`reusing achilles zeta serve on port ${decision.document.port}`);
    return { origin: decision.origin, discovery };
  }
  // shortcut: a turn the browser starts between keepAgentServe's check and this stop is cut; the window is a few ms
  if (saved && owned) await stopAchilles(saved, "owned zeta serve");
  const ws = await freePort(); let control = await freePort(); while (control === ws) control = await freePort(); await mkdir(cache, { recursive: true });
  const runDir = dirname(discovery); await mkdir(runDir, { recursive: true, mode: 0o700 }); await chmod(runDir, 0o700);
  const logPath = resolve(cache, "zeta-serve.log");
  const alternate = requestedOrigin.replace("127.0.0.1", "localhost");
  const args = [executable, "serve", "--port", String(control), "--ws", String(ws), "--ws-discovery", discovery, "--ws-origin", requestedOrigin, "--ws-origin", alternate];
  const warning = toolSubprocessWarning(process.env); if (warning) console.error(warning);
  await mkdir(pagesRoot, { recursive: true, mode: 0o700 });
  registerPagesProject(executable, pagesRoot, { ...process.env, ZETA_HOME: home }, { realHome: true });
  const log = openLog(logPath);
  const child = Bun.spawn(args, { cwd: pagesRoot, stdout: log, stderr: log, env: zetaEnv(dockerEnv({ ...process.env, PWD: pagesRoot, ZETA_HOME: home }), { realHome: true }), detached: true });
  closeSync(log);
  let outcome: "ready" | "exited";
  try { outcome = await Promise.race([waitForSpawnedServe(discovery, child.pid, ws).then(() => "ready" as const), child.exited.then(() => "exited" as const)]); }
  catch (error) { child.kill(); await child.exited; throw new Error(`${error instanceof Error ? error.message : error}. fix the error and retry:\n${await tail(logPath)}`); }
  if (outcome === "exited") {
    const logTail = await tail(logPath);
    throw new Error(zetaStoredFormatMessage(logTail, home, process.env.ACHILLES_USE_PATH_ZETA === "1", (await readFile(resolve(root, "zeta.rev"), "utf8")).trim()) ?? `zeta serve exited during startup. fix the error and retry:\n${logTail}`);
  }
  const identityAfter = await processIdentity(child.pid); if (!identityAfter) throw new Error("zeta serve disappeared during startup");
  await writeFile(resolve(cache, "zeta-serve.json"), JSON.stringify({ ...identityAfter, executable, pin, cwd: pagesRoot, agentShell: Boolean(process.env.ZETA_TOOL_SUBPROCESS) })); child.unref();
  console.log(replacingAgentServe ? AGENT_SERVE_RESTARTED : `started achilles zeta serve on port ${ws}`); return { origin: alternate, discovery };
}
async function chooseServe(requestedOrigin: string, executable: string, pin: string): Promise<{ origin: string; discovery: string }> {
  const attached = process.env.ACHILLES_ZETA_DISCOVERY;
  if (attached) return await attachServe(resolve(attached), requestedOrigin);
  return await chooseOwnedServe(resolve(achillesHome, "run/serve.json"), requestedOrigin, executable, pin);
}
async function portPid(): Promise<number | null> {
  const result = Bun.spawnSync(["lsof", "-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"]);
  if (result.exitCode !== 0) return null;
  const pid = Number(result.stdout.toString().trim().split("\n")[0]);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}
async function stopAchilles(saved: ProcessIdentity, name = "achilles") {
  process.kill(saved.pid, "SIGTERM");
  for (let i = 0; i < 100 && await processIdentity(saved.pid); i++) await Bun.sleep(100);
  if (await processIdentity(saved.pid)) throw new Error(`${name} pid ${saved.pid} did not stop; stop it with: kill ${saved.pid}`);
}
async function startAchilles(appOrigin: string, stamp: string) {
  const stateFile = resolve(cache, "achilles.json");
  let saved: AchillesState | null = null;
  try { saved = JSON.parse(await readFile(stateFile, "utf8")); } catch {}
  const pid = await portPid();
  const current = saved ? await processIdentity(saved.pid) : pid ? await processIdentity(pid) : null;
  const decision = achillesDecision(saved, current, stamp, pid);
  if (decision.kind === "reuse") { console.log(`achilles already running on ${port}; unchanged, open ${appOrigin}`); return; }
  if (decision.kind === "foreign") { console.log(`achilles on ${port} was not started by make dev; to let make dev manage it: kill ${decision.pid} && make dev PORT=${port}`); return; }
  if (decision.kind === "restart") await stopAchilles(decision.saved);
  await mkdir(cache, { recursive: true }); const logPath = resolve(cache, "achilles.log"); const log = openLog(logPath);
  const args = ["uv", "run", "achilles", "serve", "--host", "127.0.0.1", "--port", String(port)];
  // page builds run docker: use the explicit endpoint, not the current docker context
  const child = Bun.spawn(args, { stdout: log, stderr: log, env: dockerEnv(process.env), detached: true });
  closeSync(log);
  let ready = false;
  for (let i = 0; i < 150; i++) {
    const outcome = await Promise.race([fetch(`${appOrigin}/`).then(() => "ready" as const).catch(() => "wait" as const), child.exited.then(() => "exited" as const)]);
    if (outcome === "ready") { ready = true; break; }
    if (outcome === "exited") throw new Error(`achilles exited during startup:\n${await tail(logPath)}`);
    await Bun.sleep(100);
  }
  if (!ready) { child.kill(); await child.exited; throw new Error(`timed out waiting for achilles:\n${await tail(logPath)}`); }
  const identity = await processIdentity(child.pid); if (!identity) throw new Error("achilles disappeared during startup");
  await writeFile(resolve(cache, "achilles.json"), JSON.stringify({ ...identity, stamp })); child.unref();
  console.log(`achilles is ready at ${appOrigin}`);
}
async function ensurePinnedZeta() {
  const checkout = resolve(root, ".cache/zeta");
  const pin = (await readFile(resolve(root, "zeta.rev"), "utf8")).trim();
  const fresh = !existsSync(resolve(checkout, ".git"));
  console.log(`preparing pinned zeta in .cache/zeta (${fresh ? "clone + uv sync" : "fetch + checkout + uv sync"})`);
  if (fresh) {
    await mkdir(dirname(checkout), { recursive: true });
    run(["git", "clone", "https://github.com/hwang2409/zeta", checkout]);
  } else {
    const dirty = zetaCacheError(run(["git", "-C", checkout, "status", "--porcelain"], root, true));
    if (dirty) throw new Error(dirty);
    run(["git", "-C", checkout, "fetch", "--all", "--tags", "--prune"]);
  }
  run(["git", "-C", checkout, "checkout", "--detach", pin]);
  run(["uv", "sync", "--project", checkout, "--frozen"]);
}
async function zetaCheckout(): Promise<string | null> {
  const listed = Bun.spawnSync(["uv", "tool", "list", "--show-paths"]);
  const toolDir = listed.exitCode === 0 ? listed.stdout.toString().match(/^zeta .+ \((.+)\)$/m)?.[1] : undefined;
  if (!toolDir) return null;
  try {
    const receipt = await readFile(resolve(toolDir, "uv-receipt.toml"), "utf8");
    return receipt.match(/(?:editable|(?<!install-)path) = "([^"]+)"/)?.[1] ?? null;
  } catch { return null; }
}
export function zetaRemediationMessage(pin: string): string {
  return `your zeta is older than zeta.rev ${pin}; run make dev without ACHILLES_USE_PATH_ZETA to use the pinned one`;
}
export function zetaStoredFormatMessage(log: string, homePath: string, usePathZeta: boolean, pin: string): string | null {
  const match = log.match(/stored format (\d+) is newer than writer capability (\d+)/);
  if (!match) return null;
  const [, epoch, capability] = match;
  const fix = usePathZeta
    ? zetaRemediationMessage(pin)
    : `achilles' zeta pin (zeta.rev ${pin}) is older than this home (stored format ${epoch}); update achilles (git pull) or move zeta.rev to a zeta main commit with WRITER_EPOCH >= ${epoch}`;
  return `zeta serve cannot start for home ${homePath}: stored format ${epoch} is newer than writer capability ${capability}. ${fix}`;
}
export type ZetaRevision = { kind: "ok" } | { kind: "behind"; message: string } | { kind: "unknown"; reason: string };
export function zetaRevisionDecision(pin: string, checkout: string | null, headKnown: boolean, pinIsAncestor: boolean): ZetaRevision {
  if (!checkout) return { kind: "unknown", reason: "zeta is not installed from a git checkout" };
  if (!headKnown) return { kind: "unknown", reason: `the installed zeta at ${checkout} is not a git checkout` };
  if (pinIsAncestor) return { kind: "ok" };
  return { kind: "behind", message: zetaRemediationMessage(pin) };
}
async function checkZetaRevision() {
  const pin = (await readFile(resolve(root, "zeta.rev"), "utf8")).trim();
  const checkout = await zetaCheckout();
  const headKnown = checkout !== null && Bun.spawnSync(["git", "-C", checkout, "rev-parse", "HEAD"]).exitCode === 0;
  const pinIsAncestor = headKnown && Bun.spawnSync(["git", "-C", checkout!, "merge-base", "--is-ancestor", pin, "HEAD"]).exitCode === 0;
  const decision = zetaRevisionDecision(pin, checkout, headKnown, pinIsAncestor);
  if (decision.kind === "behind") throw new Error(decision.message);
  if (decision.kind === "unknown") console.error(`warning: cannot verify the installed zeta is at least the pin ${pin}: ${decision.reason}; continuing`);
}
async function ensureZetaPrerequisite(): Promise<string> {
  if (process.env.ACHILLES_USE_PATH_ZETA !== "1") await ensurePinnedZeta();
  else if (!Bun.which("zeta")) throw new Error("missing zeta: install zeta or unset ACHILLES_USE_PATH_ZETA");
  const zeta = zetaExecutable();
  const checks: [string[], string[], "serve" | "mcp"][] = [
    [[zeta, "mcp", "--help"], ["add", "show", "remove"], "mcp"],
    [[zeta, "mcp", "show", "--help"], ["--scope", "--json"], "mcp"],
    [[zeta, "mcp", "add", "--help"], ["--scope", "--url"], "mcp"],
    [[zeta, "mcp", "remove", "--help"], ["--scope"], "mcp"],
  ];
  if (!process.env.ACHILLES_ZETA_DISCOVERY) checks.unshift([[zeta, "serve", "--help"], ["--ws", "--ws-origin", "--ws-discovery"], "serve"]);
  for (const [args, required, kind] of checks) {
    const result = Bun.spawnSync(args, { cwd: root, env: zetaEnv({ ...process.env, PWD: root, ZETA_HOME: home }, { realHome: true }) });
    const help = `${result.stdout.toString()}${result.stderr.toString()}`;
    if (result.exitCode === 0 && required.every((value) => help.includes(value))) continue;
    const message = process.env.ACHILLES_USE_PATH_ZETA === "1"
      ? zetaRemediationMessage((await readFile(resolve(root, "zeta.rev"), "utf8")).trim())
      : "the pinned zeta does not provide the required command";
    if (process.env.ACHILLES_USE_PATH_ZETA === "1") throw new Error(message);
    if (kind === "serve") throw new Error(`zeta too old: ${message}`);
    throw new Error(`missing zeta mcp: ${message}`);
  }
  if (!process.env.ACHILLES_ZETA_DISCOVERY && process.env.ACHILLES_USE_PATH_ZETA === "1") await checkZetaRevision();
  await mkdir(home, { recursive: true });
  return zeta;
}
async function prerequisites(): Promise<string> {
  const fixes: Record<string, string> = {
    bun: "curl -fsSL https://bun.sh/install | bash",
    uv: "curl -LsSf https://astral.sh/uv/install.sh | sh",
    git: process.platform === "darwin" ? "xcode-select --install" : "sudo apt-get install -y git",
  };
  for (const command of ["bun", "uv", "git"]) {
    if (Bun.spawnSync(["sh", "-c", `command -v ${command}`]).exitCode) throw new Error(`missing ${command}: ${fixes[command]}`);
  }
  return await ensureZetaPrerequisite();
}
async function dev() {
  const zeta = await prerequisites();
  const webStamp = resolve(root, ".cache/web-build.stamp");
  // Test hook: skip dependency and web builds while exercising the real dev entry.
  if (process.env.ACHILLES_DEV_SKIP_BUILD !== "1") {
    run(["uv", "sync", "--group", "test"]); const fulcrumStamp = await ensureFulcrum();
    await ensureWebDependencies();
    const hash = await digest([...(await filesUnder(resolve(root, "apps/web"))), fulcrumStamp]);
    let old = ""; try { old = await readFile(webStamp, "utf8"); } catch {}
    if (old !== hash) { run(["bun", "run", "build"], resolve(root, "apps/web")); await writeFile(webStamp, hash); } else console.log("web build unchanged");
  }
  const requestedOrigin = `http://127.0.0.1:${port}`; const zetaPin = process.env.ACHILLES_ZETA_DISCOVERY ? "" : (await readFile(resolve(root, "zeta.rev"), "utf8")).trim(); const selected = await chooseServe(requestedOrigin, zeta, zetaPin);
  const achillesStamp = await digest([webStamp, ...(await filesUnder(resolve(root, "src/achilles"))), resolve(root, "pyproject.toml"), resolve(root, "uv.lock")]);
  // an owned serve runs on `home`: the old-chat migration reads its sessions there. an attached serve's home is unknown
  if (!process.env.ACHILLES_ZETA_DISCOVERY) process.env.ACHILLES_ZETA_HOME = home;
  process.env.ACHILLES_ZETA_DISCOVERY = selected.discovery;
  await ensureMcp(mcpUrl(port), zeta); await startAchilles(selected.origin, achillesStamp);
  const opener = process.platform === "darwin" ? "open" : "xdg-open";
  if (Bun.spawnSync(["sh", "-c", `command -v ${opener}`]).exitCode === 0) Bun.spawn([opener, selected.origin]); else console.log(`open ${selected.origin} in your browser`);
}
if (import.meta.main) { try { await dev(); } catch (error) { console.error(error instanceof Error ? error.message : error); process.exit(1); } }
