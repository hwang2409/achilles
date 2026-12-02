import { expect, test } from "bun:test";
import { chmod, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { fetchDeadline, ProcessOwner, retryAddressInUse, startEvalStack } from "./eval-stack";

type ProcessRow = { pid: number; ppid: number; pgid: number; executable: string; command: string };
function processRows() {
  const result = Bun.spawnSync(["ps", "axeww", "-o", "pid=,ppid=,pgid=,comm=,command="], { stdout: "pipe" });
  return result.stdout.toString().split("\n").flatMap(line => {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/); return match ? [{ pid: Number(match[1]), ppid: Number(match[2]), pgid: Number(match[3]), executable: match[4], command: match[5] }] : [];
  });
}
const pidAlive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
function descendants(root: number, rows: ProcessRow[]) {
  const ids = new Set([root]); let changed = true;
  while (changed) { changed = false; for (const row of rows) if (ids.has(row.ppid) && !ids.has(row.pid)) { ids.add(row.pid); changed = true; } }
  return rows.filter(row => ids.has(row.pid) && row.pid !== root);
}
function portClosed(port: number) {
  return new Promise<boolean>(resolve => { const socket = createConnection({ host: "127.0.0.1", port }); socket.setTimeout(500); socket.once("connect", () => { socket.destroy(); resolve(false); }); socket.once("error", () => resolve(true)); socket.once("timeout", () => { socket.destroy(); resolve(true); }); });
}

const cases = [
  // `serves`: the scenario reaches a serve process, so its walk must record a port. make's EVAL_SETUP_ONLY skips eval.ts entirely, so success runs the full scripted task.
  { name: "success", target: "eval", env: {}, exit: "zero", serves: true },
  { name: "SIGINT", target: "eval-stack", env: {}, signal: "SIGINT", exit: "nonzero", serves: false },
  { name: "SIGTERM", target: "eval-stack", env: {}, signal: "SIGTERM", exit: "nonzero", serves: true },
  { name: "task failure", target: "eval", env: { EVAL_FORCE_ERROR: "1" }, exit: "nonzero", serves: true },
  { name: "startup failure", target: "eval", env: {}, exit: "nonzero", serves: true },
] as const;

test("eval lifecycle owner leaves no process group or port behind", async () => {
  if (!Bun.which("uv")) return; // The web job reruns eval tests after installing uv.
  for (const scenario of cases) {
    const marker = await mkdtemp(join("/tmp", "achilles-eval-lifecycle-")); const seen = new Map<number, ProcessRow>(); const ports = new Set<number>(); const env = { ...process.env, TMPDIR: marker, EVAL_BACKEND: "scripted", EVAL_SKIP_BROWSER_INSTALL: "1", EVAL_SKIP_EXPLICIT_EXIT: "1", MODEL: "ollama/qwen3:4b", TASK: "harness-smoke", REPORT_DIR: join(marker, "report"), BASE: "none", ...scenario.env };
    if (scenario.signal || scenario.name === "startup failure") { const uv = Bun.which("uv")!; const wrapper = join(marker, "uv"); const fault = scenario.name === "SIGINT" ? `[ "$1" = sync ] && { sleep 60 & wait; exit $?; }` : scenario.name === "startup failure" ? `seen_zeta=\nfor argument in "$@"; do [ "$argument" = zeta ] && seen_zeta=1; [ "$seen_zeta" ] && [ "$argument" = serve ] && exit 1; done` : ""; await writeFile(wrapper, `#!/bin/sh\nprintf '%s' "$PPID" > ${JSON.stringify(join(marker, "runner.pid"))}\n${fault}\nexec ${JSON.stringify(uv)} "$@"\n`); await chmod(wrapper, 0o755); env.PATH = `${marker}:${env.PATH}`; }
    const child = spawn("make", [scenario.target], { cwd: new URL("..", import.meta.url).pathname, env, stdio: ["ignore", "pipe", "pipe"] });
    const output: Buffer[] = []; child.stdout!.on("data", chunk => output.push(Buffer.from(chunk))); child.stderr!.on("data", chunk => output.push(Buffer.from(chunk)));
    const exited = new Promise<number>(resolve => child.once("exit", code => resolve(code ?? -1))); let sent = false; let runnerPid: number | undefined; let timedOut = false; let code: number | undefined;
    try {
      for (let i = 0; i < (scenario.name === "SIGINT" ? 300 : 600) && code === undefined; i++) {
        const rows = processRows(); const active = descendants(child.pid!, rows); for (const row of active) { seen.set(row.pid, row); for (const match of row.command.matchAll(/(?:--port|--ws)\s+(\d+)/g)) ports.add(Number(match[1])); }
        if (scenario.signal && !sent) { const recorded = Number(await Bun.file(join(marker, "runner.pid")).text().catch(() => "")); const ready = scenario.name === "SIGINT" ? recorded > 0 : Buffer.concat(output).includes('"retained_state"'); if (recorded && ready) { runnerPid = recorded; process.kill(recorded, scenario.signal); sent = true; } }
        code = await Promise.race([exited, Bun.sleep(50).then(() => undefined)]);
      }
      if (code === undefined) { timedOut = true; if (runnerPid) process.kill(runnerPid, "SIGKILL"); process.kill(child.pid!, "SIGKILL"); code = await Promise.race([exited, Bun.sleep(2000).then(() => undefined)]); }
      if (code === undefined) throw new Error(`${scenario.name} did not exit: ${Buffer.concat(output).toString()}`);
      if (scenario.signal) expect(sent, `${scenario.name} was not delivered`).toBe(true);
      // an empty walk (for example a `ps` that fails on this platform) would make the survivor and port checks below vacuous
      expect(seen.size, `${scenario.name} walk saw no stack process`).toBeGreaterThan(0);
      if (scenario.serves) expect(ports.size, `${scenario.name} walk saw no serve port`).toBeGreaterThan(0);
      await Bun.sleep(200); const survivors = processRows().filter(row => row.command.includes(marker));
      expect(survivors.map(row => ({ pid: row.pid, pgid: row.pgid })), `${scenario.name} left marked processes alive`).toEqual([]);
      expect(timedOut, `${scenario.name} did not exit before its deadline`).toBe(false);
      const report = await Bun.file(join(marker, "report", "report.json")).text().catch(() => "");
      expect(scenario.exit === "zero" ? code : code === 0, `${scenario.name} exit ${code}: ${Buffer.concat(output).toString()}${report}`).toBe(scenario.exit === "zero" ? 0 : false);
      expect(await Promise.all([...ports].map(portClosed)), `${scenario.name} left ports open`).not.toContain(false);
    } finally { const survivors = processRows().filter(row => row.command.includes(marker)); for (const row of survivors.reverse()) { try { process.kill(row.pid, "SIGKILL"); } catch {} } if (code === undefined) { try { process.kill(child.pid!, "SIGKILL"); } catch {} } await rm(marker, { recursive: true, force: true }); }
  }
}, 180_000);

test("address collision retries the complete start attempt", async () => {
  let calls = 0; const result = await retryAddressInUse(async () => { calls += 1; if (calls === 1) throw new Error("EADDRINUSE"); return "started"; });
  expect(result).toBe("started"); expect(calls).toBe(2);
});

test("a setup child that exits but leaves a background process returns at once and the cleanup proof names the leftover", async () => {
  if (!Bun.which("uv")) return; // The web job reruns eval tests after installing uv.
  const marker = await mkdtemp(join("/tmp", "achilles-eval-leftover-")); const path = process.env.PATH;
  // `uv sync` exits at once but leaves a background child on its stdout, as a stuck descendant would; achilles serve then fails,
  // so the stack closes and returns its cleanup proof
  await writeFile(join(marker, "uv"), `#!/bin/sh\n[ "$1 $2" = "sync --inexact" ] && { echo synced; (/bin/sleep 30) & exit 0; }\n[ "$1 $2" = "run --no-sync" ] && exit 1\nexec ${JSON.stringify(Bun.which("uv")!)} "$@"\n`); await chmod(join(marker, "uv"), 0o755);
  process.env.PATH = `${marker}:${path}`;
  try {
    const outcome = await startEvalStack({ model: "ollama/qwen3:4b", accountHome: marker }).then(() => "started", (error: Error & { cleanup?: { leftovers?: Array<{ command: string; processes: string[] }> } }) => error);
    expect(String(outcome), "the sync must return at once, so setup reaches achilles serve").toContain("achilles exited during startup");
    const leftovers = (outcome as { cleanup: { leftovers: Array<{ command: string; processes: string[] }> } }).cleanup.leftovers;
    const leftover = leftovers.find(row => row.command === "uv sync --inexact");
    expect(leftover?.processes.some(row => row.includes("sleep 30")), `the cleanup proof must name the background process: ${JSON.stringify(leftovers)}`).toBe(true);
    for (const row of leftover!.processes) expect(() => process.kill(Number(row.split(" ")[0]), 0), `leftover ${row} must be killed`).toThrow();
  } finally {
    process.env.PATH = path;
    await rm(marker, { recursive: true, force: true });
  }
}, 180_000);

test("run() reports the command and signal when a child dies before its deadline", async () => {
  const owner = new ProcessOwner();
  try {
    await expect(owner.run("/bin/sh", ["-c", "kill -KILL $$"], undefined, 30_000))
      .rejects.toThrow(/^\/bin\/sh -c kill -KILL \$\$ killed by SIGKILL after \d+\.\d{2}s; last output: \(none\)$/);
  } finally { await owner.close(); }
});

test("run() keeps its exit code, output, and deadline while bun's event loop is blocked", async () => {
  if (!Bun.which("uv")) return; // The web job reruns eval tests after installing uv.
  const marker = await mkdtemp(join("/tmp", "achilles-eval-blocked-")); const pidFile = join(marker, "sleep.pid");
  const stack = await startEvalStack({ model: "ollama/qwen3:4b", accountHome: marker });
  let sleeper = 0;
  try {
    const done = stack.run("sh", ["-c", "echo out; echo err >&2; exit 3"]);
    const late = stack.run("sh", ["-c", `sleep 60 & echo $! > ${JSON.stringify(pidFile)}; wait`], undefined, 2_000).then(() => "returned", (error: Error) => error.message);
    for (let i = 0; i < 200 && !await Bun.file(pidFile).exists(); i++) await Bun.sleep(25);
    sleeper = Number(await Bun.file(pidFile).text());
    // a sync busy loop in a timer holds bun's event loop for 3 s, past the 2 s deadline; checked before the loop runs again
    const alive = await new Promise<boolean>(resolveBlock => setTimeout(() => { const end = Date.now() + 3_000; while (Date.now() < end) {} resolveBlock(pidAlive(sleeper)); }, 0));
    expect(alive, "the 2 s deadline must kill the child while bun's event loop is blocked").toBe(false);
    expect(await done).toEqual({ exitCode: 3, stdout: "out\n", stderr: "err\n" });
    expect(await late).toMatch(/timed out after 2s/);
  } finally {
    if (sleeper) { try { process.kill(sleeper, "SIGKILL"); } catch {} }
    await stack.close(); await rm(marker, { recursive: true, force: true });
  }
}, 240_000);

test("the eval stack starts zeta serve exactly at the registered achilles pages root", async () => {
  if (!Bun.which("uv")) return; // The web job reruns eval tests after installing uv.
  const marker = await mkdtemp(join("/tmp", "achilles-eval-pages-root-"));
  const stack = await startEvalStack({ model: "ollama/qwen3:4b", accountHome: marker });
  try {
    const discovery = JSON.parse(await Bun.file(join(stack.root, "zeta-home/run/serve.ws.json")).text());
    const { assertServeAtPagesRoot } = await import("./serveRoot");
    expect(await assertServeAtPagesRoot(discovery)).toBe(await realpath(join(stack.root, "achilles-home/pages")));
  } finally {
    await stack.close(); await rm(marker, { recursive: true, force: true });
  }
}, 240_000);

test("a SIGKILLed eval leaves no child of its stack alive", async () => {
  if (!Bun.which("uv")) return; // The web job reruns eval tests after installing uv.
  const marker = await mkdtemp(join("/tmp", "achilles-eval-sigkill-"));
  const env = { ...process.env, TMPDIR: marker, ZETA_HOME: join(marker, "zeta-home"), ACHILLES_HOME: join(marker, "achilles-home"), EVAL_BACKEND: "scripted", EVAL_SKIP_BROWSER_INSTALL: "1", EVAL_STACK_ONLY: "1", MODEL: "ollama/qwen3:4b", REPORT_DIR: join(marker, "report"), BASE: "none" };
  const child = spawn("bun", ["scripts/eval.ts", "--suite", "harness-smoke"], { cwd: new URL("..", import.meta.url).pathname, env, stdio: ["ignore", "pipe", "pipe"] });
  const output: Buffer[] = []; child.stdout!.on("data", chunk => output.push(Buffer.from(chunk))); child.stderr!.on("data", chunk => output.push(Buffer.from(chunk)));
  let pgids = new Set<number>();
  try {
    // the stack is up (achilles serve and zeta serve), then the eval is SIGKILLed, as a tool timeout does
    for (let i = 0; i < 1800 && !Buffer.concat(output).includes('"retained_state"') && child.exitCode === null; i++) await Bun.sleep(100); // a cold cache clones zeta first
    expect(Buffer.concat(output).toString(), "the eval stack did not start").toContain('"retained_state"');
    // plain pid/ppid/pgid columns: the long `ps eww` rows are only needed for the environment marker
    const groups = () => Bun.spawnSync(["ps", "-axo", "pid=,ppid=,pgid="], { stdout: "pipe" }).stdout.toString().trim().split("\n").map(line => { const [pid, ppid, pgid] = line.trim().split(/\s+/).map(Number); return { pid, ppid, pgid, executable: "", command: line }; });
    pgids = new Set(descendants(child.pid!, groups()).map(row => row.pgid));
    expect(pgids.size, `the stack has no child process groups: ${Buffer.concat(output).toString().slice(-2000)}`).toBeGreaterThan(1);
    process.kill(child.pid!, "SIGKILL");
    // by pgid: macOS ps hides the environment (the marker) of some binaries
    const alive = () => groups().filter(row => pgids.has(row.pgid));
    let survivors = alive();
    for (let i = 0; i < 50 && survivors.length; i++) { await Bun.sleep(100); survivors = alive(); }
    expect(survivors.map(row => `${row.pid} ${row.ppid} ${row.command.slice(0, 80)}`), "children of the SIGKILLed eval must exit within 5s").toEqual([]);
  } finally {
    try { process.kill(child.pid!, "SIGKILL"); } catch {}
    for (const pgid of pgids) { try { process.kill(-pgid, "SIGKILL"); } catch {} }
    await rm(marker, { recursive: true, force: true });
  }
}, 240_000);

test("a setup command that is not installed fails with its own cause", async () => {
  if (!Bun.which("uv")) return; // The web job reruns eval tests after installing uv.
  const marker = await mkdtemp(join("/tmp", "achilles-eval-missing-")); const path = process.env.PATH;
  await symlink(Bun.which("git")!, join(marker, "git")); process.env.PATH = marker; // git only: the zeta sync step finds no uv
  try {
    const outcome = await startEvalStack({ model: "ollama/qwen3:4b" }).then(() => "started", (error: Error) => String(error));
    expect(outcome, "the error must name the missing command").toMatch(/uv: (command )?not found|Executable not found/);
    expect(outcome).not.toContain("stayed open");
  } finally { process.env.PATH = path; await rm(marker, { recursive: true, force: true }); }
}, 180_000);

test("a lock release that fails after the locked work failed keeps the first error", async () => {
  if (!Bun.which("uv")) return; // The web job reruns eval tests after installing uv.
  const marker = await mkdtemp(join("/tmp", "achilles-eval-release-")); const path = process.env.PATH;
  // the lock holder never exits on its own, and the achilles sync it guards fails
  await writeFile(join(marker, "uv"), `#!/bin/sh\n[ "$1 $2" = "run --no-project" ] && { echo $$ > ${JSON.stringify(join(marker, "holder.pid"))}; for last; do :; done; echo locked > "$last"; exec sleep 600; }\n[ "$1 $2" = "sync --inexact" ] && { echo sync-broke >&2; exit 3; }\nexec ${JSON.stringify(Bun.which("uv")!)} "$@"\n`); await chmod(join(marker, "uv"), 0o755);
  process.env.PATH = `${marker}:${path}`;
  try {
    const outcome = await startEvalStack({ model: "ollama/qwen3:4b" }).then(() => "started", (error: Error) => String(error));
    expect(outcome, "the sync failure must surface, not the release timeout").toContain("could not sync achilles: sync-broke");
  } finally {
    process.env.PATH = path;
    const holder = Number(await Bun.file(join(marker, "holder.pid")).text().catch(() => "0")); if (holder) { try { process.kill(holder, "SIGKILL"); } catch {} }
    await rm(marker, { recursive: true, force: true });
  }
}, 180_000);

test("fetchDeadline ignores the user's ~/.curlrc", async () => {
  const home = await mkdtemp(join("/tmp", "achilles-eval-curlrc-")); const previous = process.env.HOME;
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("missing page", { status: 404 }) });
  try {
    await writeFile(join(home, ".curlrc"), "fail\noutput = /dev/null\ninclude\n");
    process.env.HOME = home;
    const response = await fetchDeadline(`http://127.0.0.1:${server.port}/`);
    expect(response.status).toBe(404);
    expect(await response.text()).toBe("missing page");
  } finally { process.env.HOME = previous; server.stop(true); await rm(home, { recursive: true, force: true }); }
}, 30_000);

// a fake git answers each clone with the next scripted failure (or success once they run out); a fake uv stops setup
// right after the checkout, so nothing reaches the network or a real home
async function fakeZetaClone(failures: string[]) {
  const marker = await mkdtemp(join("/tmp", "achilles-eval-clone-")); const path = process.env.PATH; const revision = `fake-${marker.split("-").pop()}`;
  const cache = resolve(new URL("..", import.meta.url).pathname, ".cache"); const calls = join(marker, "calls");
  await Promise.all(failures.map((stderr, index) => writeFile(join(marker, `fail-${index + 1}`), stderr)));
  await writeFile(join(marker, "git"), `#!/bin/sh
if [ "$1" = clone ]; then
  echo "clone prompt=$GIT_TERMINAL_PROMPT gcm=$GCM_INTERACTIVE askpass=[$GIT_ASKPASS]" >> ${JSON.stringify(calls)}; n=$(wc -l < ${JSON.stringify(calls)} | tr -d ' ')
  mkdir -p "$3/.git"; echo partial > "$3/half"
  if [ -f ${JSON.stringify(marker)}/fail-$n ]; then cat ${JSON.stringify(marker)}/fail-$n >&2; exit 128; fi
  rm "$3/half"; echo ref > "$3/.git/HEAD"; exit 0
fi
[ "$3" = checkout ] && exit 0
exec ${JSON.stringify(Bun.which("git")!)} "$@"
`);
  await writeFile(join(marker, "uv"), `#!/bin/sh\n[ "$1" = sync ] && { echo fake-uv-stop >&2; exit 3; }\nexit 1\n`);
  await chmod(join(marker, "git"), 0o755); await chmod(join(marker, "uv"), 0o755);
  process.env.PATH = `${marker}:${path}`;
  try {
    const outcome = await startEvalStack({ model: "ollama/qwen3:4b", zetaRev: revision }).then(() => "started", (error: Error) => String(error));
    const target = join(cache, `zeta-${revision}`);
    return { outcome, targetExists: await stat(target).then(() => true, () => false), calls: (await readFile(calls, "utf8").catch(() => "")).trim().split("\n").filter(Boolean), target, cloned: await Bun.file(join(target, ".git/HEAD")).exists(), halfClone: await Bun.file(join(target, "half")).exists(), leftovers: (await readdir(cache)).filter(name => name.startsWith(`zeta-${revision}`) && name !== `zeta-${revision}`) };
  } finally {
    process.env.PATH = path; await rm(marker, { recursive: true, force: true });
    for (const name of await readdir(cache).catch(() => [])) if (name.startsWith(`zeta-${revision}`)) await rm(join(cache, name), { recursive: true, force: true });
  }
}

test("a transient clone failure retries once and the clone lands complete", async () => {
  const run = await fakeZetaClone(["error: RPC failed; HTTP 502\nfatal: expected flush after ref listing"]);
  expect(run.outcome, "setup must pass the clone and stop at the fake uv").toContain("could not sync zeta override: fake-uv-stop");
  expect(run.calls).toEqual(Array(2).fill("clone prompt=0 gcm=never askpass=[]"));
  expect(run.cloned).toBe(true);
  expect(run.halfClone, "the failed try's files must not reach the target").toBe(false);
  expect(run.leftovers).toEqual([]);
}, 60_000);

test("a refused clone fails at once, names git's error, and leaves no clone or temp folder", async () => {
  const run = await fakeZetaClone(["remote: Repository not found.\nfatal: repository 'https://github.com/hwang2409/zeta/' not found"]);
  expect(run.targetExists, "a failed clone must leave no folder at the cache path").toBe(false);
  expect(run.calls.length).toBe(1);
  expect(run.outcome).toContain("could not clone zeta override:\ntry 1: remote: Repository not found.");
  expect(run.cloned).toBe(false);
  expect(run.leftovers).toEqual([]);
}, 60_000);

test("the zeta clone runs with git's prompts disabled", async () => {
  const run = await fakeZetaClone(["remote: Repository not found."]);
  expect(run.calls, "git must fail instead of asking for a username").toEqual(["clone prompt=0 gcm=never askpass=[]"]);
}, 60_000);
