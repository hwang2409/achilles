import { createServer } from "node:net";
import { closeSync, fstatSync, openSync, readFileSync, readSync, unlinkSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { mkdir, mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { dockerEnv } from "./dockerEnv";
import { connectEvalProtocol } from "./eval-protocol";
import { assertServeAtPagesRoot, PAGES_PROJECT } from "./serveRoot";
import { zetaEnv } from "./zetaEnv";

export const TOOL_POLICY = "achilles__*,mcp_discover";
// the label shown in the report when a task opts into the live page-chat tool set (zeta settings default: full tool set)
export const LIVE_TOOL_POLICY = "settings-default (full tool set incl. bash, edit, write, fetch)";
export const DEFAULT_MAX_TURNS = 20;
const RESERVED_PORTS = new Set([5190, 5191, 8765]);
const HTTP_TIMEOUT_MS = 10_000;
// a peer eval on the same checkout holds the web lock through one sync or web repair (two 10 s fetches and five 120 s steps, ~620 s)
const LOCK_TIMEOUT_MS = 900_000;
// each child runs in its own process group, so a SIGKILLed eval cannot clean up: a watchdog in that group kills the
// group once the eval pid is gone, and leaves quietly once its own command ($$ after exec) has exited.
// invariant: no eval setup wait depends on bun delivering a child-stdio event or a timer (on slow CI runners bun
// stopped delivering both, so no in-bun bound fired). the watchdog shell also owns the deadline ($2 seconds, empty for
// none): TERM to the group, KILL 5 s later, as coreutils `timeout -k 5` does; one path because macOS has no `timeout`
// shortcut: a background sleep provides the deadline without accumulating loop or wall-clock delay; the loop only
// notices normal command exit (bun 1.3.13 closes a later child's extra stdio pipe); upgrade with bun
const WATCHDOG = 'eval_pid=$1; limit=$2; shift 2; (trap "" TERM; if [ -n "$limit" ]; then (trap "" TERM; /bin/sleep "$limit"; kill -TERM 0; /bin/sleep 5; kill -KILL 0) & fi; while kill -0 "$eval_pid" && kill -0 $$; do /bin/sleep 1; done; kill -0 $$ && kill -KILL 0) >/dev/null 2>&1 & exec "$@"';
const isWatchdog = (pid: number, processes: Map<number, { ppid: number; args: string }>) => {
  const seen = new Set<number>();
  for (let current = pid; !seen.has(current);) {
    seen.add(current);
    const process = processes.get(current);
    if (!process) return false;
    if (process.args.startsWith("/bin/sh -c eval_pid=")) return true;
    current = process.ppid;
  }
  return false;
};
// a child writes into an unlinked file only it and this process hold: no pipe or socket for bun to drain, and no file
// left behind (with a token in it) if the eval is SIGKILLed
function scratchFile() {
  const path = join(tmpdir(), `achilles-eval-out-${process.pid}-${Math.random().toString(36).slice(2)}`); const fd = openSync(path, "w+", 0o600); unlinkSync(path);
  return { fd, read() { const buffer = Buffer.alloc(fstatSync(fd).size); readSync(fd, buffer, 0, buffer.length, 0); return buffer.toString(); }, close() { closeSync(fd); } };
}
const started = performance.now();
const progress = (stage: string) => console.error(`eval setup: ${stage} (${((performance.now() - started) / 1000).toFixed(1)}s)`);
export type CleanupProof = { pids: number[]; pgids: number[]; process_groups: Array<{ pgid: number; pids: number[] }>; leftovers: Leftover[]; ports: number[]; pids_dead: boolean; pgids_dead: boolean; ports_closed: boolean; discovery_pid_dead: boolean; discovery_cleaned: boolean };
export type EvalStackConfig = { achillesDir?: string; zetaRev?: string; model?: string; accountHome?: string; ollamaBaseUrl?: string; maxTurns?: number; root?: string; approval?: "allow" | "ask"; signal?: AbortSignal; liveTools?: boolean; beforeDelete?: (root: string) => Promise<void> };
export type EvalStack = { achillesOrigin: string; zetaOrigin: string; achillesDir: string; achillesSha: string; zetaSha: string; provider: string; model: string; root: string; accountHome: string; toolPolicy: string; cleanup?: CleanupProof; run(command: string, args: string[], cwd?: string, timeoutMs?: number): Promise<{ exitCode: number; stdout: string; stderr: string }>; restartZeta(): Promise<{ killed_pid: number; started_pid: number }>; close(): Promise<CleanupProof> };

// an http request as one curl child (see the invariant at WATCHDOG); curl reads its options from an unlinked config
// file, so a bearer header never shows in `ps`; -q first, so a ~/.curlrc cannot change what it prints
export async function fetchDeadline(input: string | URL, init: RequestInit = {}, signal?: AbortSignal, timeoutMs = HTTP_TIMEOUT_MS) {
  signal?.throwIfAborted();
  const quote = (value: string) => `"${value.replace(/[\\"]/g, match => `\\${match}`).replace(/\n/g, "\\n").replace(/\r/g, "\\r")}"`;
  const lines = [`url = ${quote(String(input))}`, `request = ${quote(init.method ?? "GET")}`, "silent", "show-error", `max-time = ${Math.ceil(timeoutMs / 1000)}`, `write-out = ${quote("\n%{http_code}")}`];
  for (const [key, value] of new Headers(init.headers)) lines.push(`header = ${quote(`${key}: ${value}`)}`);
  if (init.body !== undefined && init.body !== null) lines.push(`data-binary = ${quote(String(init.body))}`);
  const config = scratchFile(); writeSync(config.fd, lines.join("\n"), 0); // pwrite: the shared offset stays at 0 for curl
  const owner = new ProcessOwner(signal);
  try {
    // the 5 s past curl's own --max-time only backs up a curl that ignores it
    const result = await owner.run("curl", ["-q", "-K", "-"], undefined, timeoutMs + 5_000, config.fd);
    signal?.throwIfAborted();
    if (result.exitCode === 28) throw new Error(`${input} timed out after ${timeoutMs / 1000}s`);
    if (result.exitCode) throw new Error(`fetch ${input} failed (curl exit ${result.exitCode}): ${result.stderr.trim()}`);
    const split = result.stdout.lastIndexOf("\n");
    // shortcut: no redirects and no response headers (no eval endpoint redirects, no caller reads headers); add `location` and `include` parsing when one does
    return new Response(result.stdout.slice(0, split), { status: Number(result.stdout.slice(split + 1)) });
  } finally { config.close(); await owner.close(); }
}
async function freePort(excluding = new Set<number>()) {
  for (;;) {
    const port = await new Promise<number>((ok, fail) => { const server = createServer(); server.once("error", fail); server.listen(0, "127.0.0.1", () => { const value = (server.address() as { port: number }).port; server.close(() => ok(value)); }); });
    if (!RESERVED_PORTS.has(port) && !excluding.has(port)) return port;
  }
}
const reap = (pgid: number) => { try { process.kill(-pgid, "SIGKILL"); } catch {} };
const pidAlive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
function processGroups() {
  const output = Bun.spawnSync(["ps", "-axo", "pid=,pgid="], { stdout: "pipe", stderr: "pipe" });
  if (output.exitCode) throw new Error("could not inspect eval process groups");
  const groups = new Map<number, number[]>();
  for (const line of output.stdout.toString().split("\n")) {
    const [pid, pgid] = line.trim().split(/\s+/).map(Number); if (!pid || !pgid) continue;
    groups.set(pgid, [...(groups.get(pgid) ?? []), pid]);
  }
  return groups;
}
// waits outside bun's timers: one bounded shell loop, and bun awaits only its exit
function shellWait(script: string, ...args: string[]) {
  const child = spawn("/bin/sh", ["-c", script, "sh", ...args], { stdio: "ignore" });
  return new Promise<boolean>(resolveWait => { child.once("exit", code => resolveWait(code === 0)); child.once("error", () => resolveWait(false)); });
}
const groupGone = (pgid: number, tries: number) => shellWait('i=0; while [ "$i" -lt "$2" ] && ps -axo pgid= | grep -qx " *$1"; do /bin/sleep 0.1; i=$((i+1)); done; ! ps -axo pgid= | grep -qx " *$1"', String(pgid), String(tries));
class ProcessTimeoutError extends Error {}
// a process left in a finished run()'s group, other than the group's own watchdog
export type Leftover = { command: string; processes: string[] };
export class ProcessOwner {
  private groups = new Map<number, ChildProcess>();
  private leftovers: Leftover[] = [];
  private closing?: Promise<{ pids: number[]; pgids: number[]; process_groups: Array<{ pgid: number; pids: number[] }>; pids_dead: boolean; pgids_dead: boolean; leftovers: Leftover[] }>;
  private detachAbort: () => void;
  constructor(signal?: AbortSignal) {
    const cancel = () => { void this.close(); }; this.detachAbort = () => signal?.removeEventListener("abort", cancel);
    signal?.addEventListener("abort", cancel, { once: true }); if (signal?.aborted) cancel();
  }
  // a done child's group still holds its watchdog (and any leftover descendant): it goes when the child exits, or for
  // run() once its leftovers are recorded, so a descendant that outlives its command is reported, not silently killed
  spawn(command: string, args: string[], options: Parameters<typeof spawn>[2], reapOnExit = true, timeoutMs?: number) {
    if (this.closing) throw new Error("eval process owner is closing");
    const limit = timeoutMs === undefined ? "" : String(timeoutMs / 1000);
    const process = spawn("/bin/sh", ["-c", WATCHDOG, "sh", String(globalThis.process.pid), limit, command, ...args], { ...options, detached: true }); const pgid = process.pid;
    if (pgid) { this.groups.set(pgid, process); process.once("exit", () => { if (this.groups.get(pgid) === process) this.groups.delete(pgid); if (reapOnExit) reap(pgid); }); }
    return process;
  }
  // output goes to files and the deadline lives in the watchdog shell, so this waits only for the child's exit
  async run(command: string, args: string[], cwd?: string, timeoutMs = 15_000, stdin?: number, env?: NodeJS.ProcessEnv) {
    const label = [command, ...args.slice(0, 2)].join(" "); const out = scratchFile(); const err = scratchFile(); const started = performance.now();
    try {
      const process = this.spawn(command, args, { cwd, env, stdio: [stdin ?? "ignore", out.fd, err.fd] }, false, timeoutMs);
      const exit = await new Promise<{ code: number | null; signal: string | null; error?: string }>(resolveExit => { process.once("exit", (code, signal) => resolveExit({ code, signal })); process.once("error", error => resolveExit({ code: null, signal: null, error: error.message })); });
      const pgid = process.pid;
      try {
        if (pgid) {
          const processes = new Map<number, { ppid: number; args: string }>();
          const groupProcesses: Array<{ pid: number; args: string }> = [];
          for (const line of Bun.spawnSync(["ps", "-axo", "pid=,ppid=,pgid=,args="], { stdout: "pipe", stderr: "ignore" }).stdout.toString().split("\n")) {
            const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/); if (!match) continue;
            const [pid, ppid, processGroup] = match.slice(1, 4).map(Number); const args = match[4]; processes.set(pid, { ppid, args });
            if (processGroup === pgid && pid !== pgid) groupProcesses.push({ pid, args });
          }
          const rows = groupProcesses.filter(process => !isWatchdog(process.pid, processes)).map(process => `${process.pid} ${process.args}`);
          if (rows.length) this.leftovers.push({ command: label, processes: rows });
        }
      } finally { if (pgid) reap(pgid); }
      const stdout = out.read(); const stderr = err.read(); const lastOutput = `${stdout}${stderr}`.trim().slice(-500) || "(none)";
      if (exit.error) throw new Error(`${label} failed to start: ${exit.error}; last output: ${lastOutput}`);
      if (exit.signal) {
        const elapsed = performance.now() - started;
        if (elapsed >= timeoutMs) throw new ProcessTimeoutError(`${label} timed out after ${timeoutMs / 1000}s; last output: ${lastOutput}`);
        throw new Error(`${label} killed by ${exit.signal} after ${(elapsed / 1000).toFixed(2)}s; last output: ${lastOutput}`);
      }
      return { exitCode: exit.code ?? -1, stdout, stderr };
    } finally { out.close(); err.close(); }
  }
  private async stopGroup(pgid: number, owned: ChildProcess) {
    const stillOwned = () => this.groups.get(pgid) === owned && owned.exitCode === null;
    for (const signal of ["SIGTERM", "SIGKILL"] as const) {
      if (!stillOwned()) return;
      try { globalThis.process.kill(-pgid, signal); } catch {}
      if (await groupGone(pgid, 20) || !stillOwned()) return;
    }
  }
  // a crash, not a shutdown: SIGKILL to the one group this owner started, then wait until the group is gone
  async kill(owned: ChildProcess) {
    const pgid = owned.pid; if (!pgid || this.groups.get(pgid) !== owned) throw new Error("eval process owner does not own that process");
    try { globalThis.process.kill(-pgid, "SIGKILL"); } catch {}
    if (!await groupGone(pgid, 50)) throw new Error(`process group ${pgid} survived SIGKILL`);
  }
  close() { return this.closing ??= (async () => {
    this.detachAbort(); const owned = [...this.groups.entries()].filter(([pgid, process]) => this.groups.get(pgid) === process && process.exitCode === null);
    if (!owned.length) return { pids: [], pgids: [], process_groups: [], pids_dead: true, pgids_dead: true, leftovers: this.leftovers };
    const before = processGroups(); const pgids = owned.map(([pgid]) => pgid); const process_groups = pgids.map(pgid => ({ pgid, pids: [...new Set([pgid, ...(before.get(pgid) ?? [])])] }));
    for (const [pgid, process] of [...owned].reverse()) await this.stopGroup(pgid, process);
    const after = processGroups(); const pids = [...new Set(process_groups.flatMap(group => group.pids))]; const proof = { pids, pgids, process_groups, pids_dead: pids.every(pid => !pidAlive(pid)), pgids_dead: pgids.every(pgid => !after.has(pgid)), leftovers: this.leftovers };
    if (!proof.pids_dead || !proof.pgids_dead) throw new Error(`eval process cleanup failed: ${JSON.stringify(proof)}`);
    return proof;
  })(); }
}
// curl exit 7: nothing accepted the connection
const portClosed = (port: number) => shellWait('curl -q -s -o /dev/null --max-time 1 "http://127.0.0.1:$1/"; [ $? -eq 7 ]', String(port));
async function gitSha(owner: ProcessOwner, dir: string) { const result = await owner.run("git", ["-C", dir, "rev-parse", "HEAD"]); if (result.exitCode) throw new Error(`${dir} is not a git checkout`); return result.stdout.trim(); }
async function selectedModel(owner: ProcessOwner, zeta: string, sourceHome: string, override?: string) {
  let value = override;
  if (!value) { const match = (await readFile(join(sourceHome, "settings.toml"), "utf8")).match(/^\s*model\s*=\s*["']([^"']+)["']/m); if (!match) throw new Error("zeta settings has no model selection; set MODEL"); value = match[1]; }
  const slash = value.indexOf("/"); const namedProvider = slash > 0 ? value.slice(0, slash) : undefined; const model = slash > 0 ? value.slice(slash + 1) : value;
  const result = await owner.run("uv", ["run", "--project", zeta, "python", "-c", "from zeta.models.catalog import provider_for_model; import sys; print(provider_for_model(sys.argv[1]))", model], undefined, 120_000);
  if (result.exitCode) throw new Error(`invalid model selection: ${result.stderr.trim()}`);
  const provider = result.stdout.trim(); if (namedProvider && namedProvider !== provider) throw new Error(`model ${model} belongs to ${provider}, not ${namedProvider}`);
  return { provider, model };
}
// `approval`: the task's approval mode, which achilles serve gives the page, so the browser's chat asks like a user's
function childEnvironment(root: string, accountHome: string, ollamaBaseUrl?: string, approval?: string) {
  const env: NodeJS.ProcessEnv = {};
  // page builds run in docker: achilles serve must use the daemon the fixture setup used
  for (const key of ["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "SSL_CERT_FILE", "SSL_CERT_DIR", "NO_PROXY", "ACHILLES_DOCKER_HOST", "DOCKER_HOST", "DOCKER_CONTEXT"]) if (Bun.env[key]) env[key] = Bun.env[key];
  return { ...dockerEnv(env), ACHILLES_HOME: join(root, "achilles-home"), ACHILLES_ZETA_DISCOVERY: join(root, "zeta-home/run/serve.ws.json"), ZETA_HOME: join(root, "zeta-home"), ZETA_ACCOUNT_HOME: accountHome, ZETA_ANTHROPIC_OAUTH_COMPAT: "1", ...(ollamaBaseUrl ? { ZETA_OLLAMA_BASE_URL: ollamaBaseUrl } : {}), ...(approval ? { ACHILLES_APPROVAL: approval } : {}) };
}
async function prepareTargetWeb(owner: ProcessOwner, achillesDir: string) {
  const cache = join(achillesDir, ".cache", "fulcrum");
  if (!await readFile(join(cache, ".git/HEAD"), "utf8").then(() => true, () => false)) {
    progress("fulcrum clone"); const clone = await owner.run("git", ["clone", "https://github.com/hwang2409/fulcrum", cache], achillesDir, 120_000);
    if (clone.exitCode) throw new Error(`target web setup failed; run: make eval (${clone.stderr.trim()})`);
    progress("fulcrum checkout"); const checkout = await owner.run("git", ["-C", cache, "checkout", "--detach", (await readFile(join(achillesDir, "fulcrum.rev"), "utf8")).trim()], achillesDir, 120_000);
    if (checkout.exitCode) throw new Error(`target web setup failed; run: make eval (${checkout.stderr.trim()})`);
  }
  if (!await Bun.file(join(cache, "node_modules/.bin/tsc")).exists()) {
    progress("fulcrum install"); const install = await owner.run("bun", ["install", "--frozen-lockfile"], cache, 120_000);
    if (install.exitCode) throw new Error(`target web setup failed; run: cd ${cache} && bun install --frozen-lockfile`);
  }
  progress("fulcrum prepare web"); const setup = await owner.run("env", [`FULCRUM_DIR=${cache}`, "bun", "scripts/fulcrum.ts", "--prepare-web"], achillesDir, 120_000);
  if (setup.exitCode) throw new Error(`target web setup failed; run: FULCRUM_DIR=${cache} bun scripts/fulcrum.ts --prepare-web`);
  progress("target web build"); const build = await owner.run("bun", ["run", "build"], join(achillesDir, "apps/web"), 120_000);
  if (build.exitCode) throw new Error(`target web setup failed; run: cd ${join(achillesDir, "apps/web")} && bun run build`);
}

export function targetWebNeedsRepair(ok: boolean, body: string) { return !ok || /static file not found/i.test(body); }
// evals sharing a checkout take turns: vite empties apps/web/dist while it builds, so a peer's repair breaks this check,
// and two `uv run`s building one new venv at once let one import a half-installed package
async function withTargetWebLock(owner: ProcessOwner, achillesDir: string, work: () => Promise<void>) {
  const path = join(achillesDir, ".cache", "eval-web.lock"); await mkdir(join(achillesDir, ".cache"), { recursive: true });
  // the holder marks the lock in a file a shell loop waits on (see the invariant at WATCHDOG); release kills it, and the
  // kernel drops the flock with the process
  const marker = join(tmpdir(), `achilles-eval-locked-${process.pid}-${Math.random().toString(36).slice(2)}`);
  const holder = owner.spawn("uv", ["run", "--no-project", "python", "-c", "import fcntl, signal, sys\nlock = open(sys.argv[1], 'a')\nfcntl.flock(lock, fcntl.LOCK_EX)\nwith open(sys.argv[2], 'w') as marker: marker.write('locked')\nsignal.pause()", path, marker], { stdio: "ignore" });
  const release = async () => { await rm(marker, { force: true }); if (holder.exitCode === null && holder.signalCode === null) await owner.kill(holder); };
  try {
    const locked = await owner.run("/bin/sh", ["-c", 'until [ -s "$1" ]; do kill -0 "$2" 2>/dev/null || exit 3; /bin/sleep 0.1; done', "sh", marker, String(holder.pid ?? 0)], undefined, LOCK_TIMEOUT_MS)
      .catch((error: Error) => { throw error instanceof ProcessTimeoutError ? new Error(`timed out after ${LOCK_TIMEOUT_MS / 1000}s waiting for ${path}; another eval on this checkout holds it`) : error; });
    if (locked.exitCode) throw new Error(`could not lock ${path}`);
    await work();
  } catch (error) { await release().catch(() => {}); throw error; } // a failed release must not hide why the work failed
  await release();
}
// inexact, so a developer checkout keeps its test group (pytest, ruff) in .venv
async function syncTarget(owner: ProcessOwner, achillesDir: string) {
  await withTargetWebLock(owner, achillesDir, async () => {
    progress("achilles uv sync"); const sync = await owner.run("uv", ["sync", "--inexact", "--project", achillesDir], undefined, 120_000);
    if (sync.exitCode) throw new Error(`could not sync achilles: ${sync.stderr.trim()}`);
  });
}
async function ensureTargetWeb(owner: ProcessOwner, achillesDir: string, origin: string) {
  await withTargetWebLock(owner, achillesDir, async () => {
    const response = await fetchDeadline(`${origin}/`);
    const body = await response.text();
    if (!targetWebNeedsRepair(response.ok, body)) return;
    await prepareTargetWeb(owner, achillesDir);
    const retry = await fetchDeadline(`${origin}/`); const retryBody = await retry.text();
    if (targetWebNeedsRepair(retry.ok, retryBody)) throw new Error(`target web is unavailable; run: cd ${join(achillesDir, "apps/web")} && bun run build`);
  });
}

async function startupFailure(root: string, label: string) {
  const text = (await Promise.all(["achilles-home/serve.log", "zeta-home/serve.log"].map(path => readFile(join(root, path), "utf8").catch(() => "")))).join("\n");
  throw new Error(`${label}${/EADDRINUSE|address already in use/i.test(text) ? ": EADDRINUSE" : ""}`);
}
// one shell loop each (see the invariant at WATCHDOG); 30 s is the old bound of 300 polls 100 ms apart
const STARTUP_TIMEOUT_MS = 30_000;
async function waitForAchilles(owner: ProcessOwner, origin: string, process: ChildProcess, root: string, signal?: AbortSignal) {
  // another eval's achilles can answer on a port freePort handed out twice; uvicorn logs this line only after its own bind,
  // and startAttempt truncates the log, so a line from a lost earlier attempt cannot count
  const script = 'until grep -q "Uvicorn running on" "$1" 2>/dev/null && curl -q -sf -o /dev/null --max-time 1 "$2"; do kill -0 "$3" 2>/dev/null || exit 3; /bin/sleep 0.1; done';
  const ready = await owner.run("/bin/sh", ["-c", script, "sh", join(root, "achilles-home/serve.log"), `${origin}/api/pages/home`, String(process.pid ?? 0)], undefined, STARTUP_TIMEOUT_MS).catch((error: Error) => error);
  signal?.throwIfAborted();
  if (ready instanceof Error) { if (ready instanceof ProcessTimeoutError) await startupFailure(root, "timed out waiting for achilles"); throw ready; }
  if (ready.exitCode) await startupFailure(root, "achilles exited during startup");
}
async function waitForDiscovery(owner: ProcessOwner, root: string, process: ChildProcess, signal?: AbortSignal) {
  const path = join(root, "zeta-home/run/serve.ws.json");
  // zeta replaces the file atomically, so a non-empty file is the whole row
  const ready = await owner.run("/bin/sh", ["-c", 'until [ -s "$1" ]; do kill -0 "$2" 2>/dev/null || exit 3; /bin/sleep 0.1; done', "sh", path, String(process.pid ?? 0)], undefined, STARTUP_TIMEOUT_MS).catch((error: Error) => error);
  signal?.throwIfAborted();
  if (ready instanceof Error) { if (ready instanceof ProcessTimeoutError) await startupFailure(root, "timed out waiting for zeta discovery"); throw ready; }
  if (ready.exitCode) await startupFailure(root, "zeta exited during startup");
  const row = JSON.parse(readFileSync(path, "utf8")); return { url: `ws://127.0.0.1:${row.port}`, controller_token: row.controller_token as string };
}

async function startAttempt(config: EvalStackConfig, owner: ProcessOwner, root: string, achillesDir: string, zeta: string, selected: { provider: string; model: string }, shas: { achilles: string; zeta: string }, accountHome: string): Promise<EvalStack> {
  await mkdir(join(root, "zeta-home/run"), { recursive: true }); await mkdir(join(root, "achilles-home"), { recursive: true });
  await Bun.write(join(root, "zeta-home/settings.toml"), "[memory]\nauto = false\n[inbox]\nenabled = false\n");
  const achillesPort = await freePort(); const zetaPort = await freePort(new Set([achillesPort]));
  await Bun.write(join(root, "zeta-home/mcp.json"), JSON.stringify({ servers: { achilles: { transport: "streamable-http", url: `http://127.0.0.1:${achillesPort}/mcp/` } } }));
  const env = childEnvironment(root, accountHome, config.ollamaBaseUrl, config.approval);
  const achillesOrigin = `http://127.0.0.1:${achillesPort}`; const zetaOrigin = `ws://127.0.0.1:${zetaPort}`; let closing: Promise<CleanupProof> | undefined; let stack: EvalStack | undefined; let lostPort: number | undefined;
  const close = () => closing ??= (async () => {
    const discoveryPath = join(root, "zeta-home/run/serve.ws.json"); let discoveryPid = 0;
    try { discoveryPid = Number(JSON.parse(await readFile(discoveryPath, "utf8")).pid ?? 0); } catch {}
    const processProof = await owner.close();
    const proof: CleanupProof = { ...processProof, ports: [achillesPort, zetaPort], ports_closed: (await Promise.all([achillesPort, zetaPort].filter(port => port !== lostPort).map(portClosed))).every(Boolean), discovery_pid_dead: !discoveryPid || !pidAlive(discoveryPid), discovery_cleaned: false };
    await rm(join(root, "zeta-home/run"), { recursive: true, force: true }); proof.discovery_cleaned = true; if (stack) stack.cleanup = proof;
    if (!proof.pids_dead || !proof.pgids_dead || !proof.ports_closed || !proof.discovery_pid_dead) throw new Error(`stack cleanup verification failed: ${JSON.stringify(proof)}`);
    return proof;
  })();
  try {
    config.signal?.throwIfAborted();
    progress("achilles sync"); await syncTarget(owner, achillesDir);
    const achillesLog = openSync(join(root, "achilles-home/serve.log"), "w"); const achillesProcess = owner.spawn("uv", ["run", "--no-sync", "--project", achillesDir, "achilles", "serve", "--host", "127.0.0.1", "--port", String(achillesPort)], { cwd: achillesDir, env, stdio: ["ignore", achillesLog, achillesLog] }); closeSync(achillesLog);
    progress("achilles serve"); await waitForAchilles(owner, achillesOrigin, achillesProcess, root, config.signal); progress("target web"); await ensureTargetWeb(owner, achillesDir, achillesOrigin); if (Bun.env.EVAL_FORCE_STARTUP_FAILURE === "1") throw new Error("forced eval startup failure");
    // a live-tools task drops the narrow eval tool policy so the session carries zeta's full default tool set, exactly
    // like a `make dev` / achilles serve page chat; the achilles__* MCP tools stay available either way
    const toolArgs = config.liveTools ? [] : ["--tools", TOOL_POLICY];
    // zeta reads chats by id only in serve's launch project, taken from its cwd at start: register the pages project,
    // then start serve exactly at its root (as make dev does)
    const pagesRoot = join(root, "achilles-home/pages");
    progress("zeta pages project"); const registered = await owner.run("uv", ["run", "--project", zeta, "zeta", "project", "init", pagesRoot, "--name", PAGES_PROJECT, "--scope", "directory"], pagesRoot, 120_000, undefined, zetaEnv(env, { tempRoot: root }));
    if (registered.exitCode) throw new Error(`zeta project init ${pagesRoot} failed: ${registered.stderr.trim()}`);
    const spawnZeta = () => { const zetaLog = openSync(join(root, "zeta-home/serve.log"), "a"); const child = owner.spawn("uv", ["run", "--project", zeta, "zeta", "--yolo", "--max-turns", String(config.maxTurns ?? DEFAULT_MAX_TURNS), "serve", "--ws", String(zetaPort), "--ws-origin", achillesOrigin, "--provider", selected.provider, "--model", selected.model, ...toolArgs, "--cwd", pagesRoot, "--no-auto-memory"], { cwd: pagesRoot, env: zetaEnv(env, { tempRoot: root }), stdio: ["ignore", zetaLog, zetaLog] }); closeSync(zetaLog); return child; };
    progress("zeta serve"); let zetaProcess = spawnZeta();
    const discovery = await waitForDiscovery(owner, root, zetaProcess, config.signal);
    await assertServeAtPagesRoot(JSON.parse(await readFile(join(root, "zeta-home/run/serve.ws.json"), "utf8")));
    // the same serve again on the same port and home; the stale discovery file goes first so the wait sees the new process
    const restartZeta = async () => {
      const killed_pid = zetaProcess.pid!; await owner.kill(zetaProcess); await rm(join(root, "zeta-home/run/serve.ws.json"), { force: true });
      zetaProcess = spawnZeta(); await waitForDiscovery(owner, root, zetaProcess, config.signal); return { killed_pid, started_pid: zetaProcess.pid! };
    }; progress("zeta protocol"); const preflight = await connectEvalProtocol(discovery); await preflight.close(); progress("stack ready");
    stack = { root, achillesDir, achillesSha: shas.achilles, zetaSha: shas.zeta, achillesOrigin, zetaOrigin, provider: selected.provider, model: selected.model, accountHome, toolPolicy: config.liveTools ? LIVE_TOOL_POLICY : TOOL_POLICY, run: (command, args, cwd, timeoutMs) => owner.run(command, args, cwd, timeoutMs), restartZeta, close };
    return stack;
  } catch (error) {
    const detail = error as Error & { cleanup?: CleanupProof };
    // a lost port race leaves that port open in the process that won it, so it is not ours to prove closed
    if (/EADDRINUSE|address already in use/i.test(String(error))) lostPort = String(error).includes("achilles") ? achillesPort : zetaPort;
    detail.cleanup = await close(); throw detail;
  }
}

export async function retryAddressInUse<T>(start: (attempt: number) => Promise<T>, attempts = 5): Promise<T> {
  let last: unknown; for (let attempt = 1; attempt <= attempts; attempt++) { try { return await start(attempt); } catch (error) { last = error; if (attempt === attempts || !/EADDRINUSE|address already in use/i.test(String(error))) throw error; } } throw last;
}
// git fails at once instead of asking for a username on a tty it does not have (no token: the repo is public)
const NO_PROMPT_GIT = ["/usr/bin/env", "GIT_TERMINAL_PROMPT=0", "GCM_INTERACTIVE=never", "GIT_ASKPASS=", "git"];
// a cut-off GitHub response or an anonymous 401 on this public repo; "Repository not found" or a 403 is a real refusal
const TRANSIENT_CLONE = /\b5\d\d\b|RPC failed|expected flush|early EOF|Connection reset|timed out|Could not resolve host|could not read Username|terminal prompts disabled|\b401\b/i;
const CLONE_BACKOFF_MS = [2_000, 4_000];
// the clone lands in a temp sibling and is renamed into place only when complete, so a parallel test never sees a half
// clone and a failed one leaves nothing behind; a peer that renamed first wins and this copy goes
async function cloneZeta(owner: ProcessOwner, zeta: string, revision: string) {
  await mkdir(join(zeta, ".."), { recursive: true }); const temp = await mkdtemp(`${zeta}.clone-`); const errors: string[] = [];
  try {
    for (let attempt = 0; ; attempt++) {
      progress("zeta clone"); const clone = await owner.run(NO_PROMPT_GIT[0], [...NO_PROMPT_GIT.slice(1), "clone", "https://github.com/hwang2409/zeta", join(temp, "zeta")], undefined, 120_000);
      if (!clone.exitCode) break;
      errors.push(`try ${attempt + 1}: ${clone.stderr.trim().slice(-500)}`); await rm(join(temp, "zeta"), { recursive: true, force: true });
      if (attempt === CLONE_BACKOFF_MS.length || !TRANSIENT_CLONE.test(clone.stderr)) throw new Error(`could not clone zeta override:\n${errors.join("\n")}`);
      await Bun.sleep(CLONE_BACKOFF_MS[attempt]);
    }
    progress("zeta git checkout"); const checkout = await owner.run("git", ["-C", join(temp, "zeta"), "checkout", "--detach", revision], undefined, 120_000); if (checkout.exitCode) throw new Error(`could not checkout zeta override: ${checkout.stderr.trim()}`);
    await rename(join(temp, "zeta"), zeta).catch(async error => { if (!await readFile(join(zeta, ".git/HEAD"), "utf8").then(() => true, () => false)) throw error; });
  } finally { await rm(temp, { recursive: true, force: true }); }
}
async function zetaCheckout(owner: ProcessOwner, achillesDir: string, requested?: string) {
  const harnessRoot = resolve(new URL("..", import.meta.url).pathname); const pin = (await readFile(join(achillesDir, "zeta.rev"), "utf8")).trim(); const revision = requested ?? pin;
  const zeta = join(harnessRoot, ".cache", `zeta-${revision}`);
  if (!await readFile(join(zeta, ".git/HEAD"), "utf8").then(() => true, () => false)) await cloneZeta(owner, zeta, revision);
  { progress("zeta uv sync"); const sync = await owner.run("uv", ["sync", "--project", zeta, "--frozen"], undefined, 120_000); if (sync.exitCode) throw new Error(`could not sync zeta override: ${sync.stderr.trim()}`); }
  const expected = (await owner.run("git", ["-C", zeta, "rev-parse", revision])).stdout.trim(); const actual = await gitSha(owner, zeta);
  if (!expected || actual !== expected) throw new Error(`zeta checkout mismatch: requested ${revision}, got ${actual}`); return { zeta, sha: actual };
}
export async function startEvalStack(config: EvalStackConfig = {}): Promise<EvalStack> {
  return retryAddressInUse(async () => {
    const owner = new ProcessOwner(config.signal); const achillesDir = resolve(config.achillesDir ?? new URL("..", import.meta.url).pathname); const root = resolve(config.root ?? await mkdtemp(join(Bun.env.TMPDIR ?? "/tmp", "achilles-eval-")));
    try {
      progress("zeta checkout"); const selectedZeta = await zetaCheckout(owner, achillesDir, config.zetaRev); const zeta = selectedZeta.zeta; const shas = { achilles: await gitSha(owner, achillesDir), zeta: selectedZeta.sha };
      const sourceHome = resolve(Bun.env.ZETA_HOME ?? join(Bun.env.HOME ?? "", ".zeta")); progress("model selection"); const selected = await selectedModel(owner, zeta, sourceHome, config.model); const accountHome = config.accountHome ?? Bun.env.EVAL_ACCOUNT_HOME ?? sourceHome;
      return await startAttempt(config, owner, root, achillesDir, zeta, selected, shas, accountHome);
    } catch (error) { await owner.close(); if (config.beforeDelete) await config.beforeDelete(root); await rm(root, { recursive: true, force: true }); throw error; }
  });
}
