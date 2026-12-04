import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, rename, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { createConnection, createServer, type Server } from "node:net";
import { userInfo } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ownedProcessMatches, processIdentity, type ProcessIdentity } from "./processOwnership";
import { installHostedConfig } from "./hostedPolicy";
import { zetaEnv } from "./zetaEnv";

class HostedError extends Error {}
const badConfig = () => new HostedError("invalid hosted configuration");
const badState = () => new HostedError("hosted state is incomplete, stale, or does not match this release/configuration");
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const loopback = "127.0.0.1";
const stopRequest = "S";
const stopTimeout = 2_000;

async function config() {
  const env = process.env;
  const path = env.ACHILLES_HOSTED_DATA ?? "";
  const origin = env.ACHILLES_HOSTED_ORIGIN ?? "";
  const login = env.ACHILLES_HOSTED_LOGIN ?? "";
  const url = URL.parse(origin);
  const provider = env.ACHILLES_HOSTED_PROVIDER ?? "";
  const model = env.ACHILLES_HOSTED_MODEL ?? "";
  if (![provider, model].every(value => /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(value))) throw badConfig();
  if (!isAbsolute(path) || !url || url.protocol !== "https:" || url.origin !== origin ||
      !/^[^\s,@]+@[^\s,@]+$/.test(login) || login.length > 254) throw badConfig();
  const ports = [env.ACHILLES_HOSTED_APP_PORT, env.ACHILLES_HOSTED_ZETA_PORT, env.ACHILLES_HOSTED_ZETA_WS_PORT].map(value => {
    if (!/^[1-9][0-9]{0,4}$/.test(value ?? "")) throw badConfig();
    const port = Number(value);
    if (port < 1024 || port > 65535) throw badConfig();
    return port;
  });
  if (new Set(ports).size !== ports.length) throw badConfig();
  const data = await realpath(path);
  const release = await realpath(fileURLToPath(new URL("..", import.meta.url)));
  const { homedir, uid } = userInfo();
  const within = (child: string, parent: string) => child === parent || child.startsWith(`${parent}/`);
  const protectedDirs = [join(homedir, ".zeta"), join(homedir, ".local/share/achilles"), release];
  for (const dir of [...protectedDirs]) protectedDirs.push(await realpath(dir).catch(() => dir));
  const meta = await lstat(data);
  if (data === "/" || !meta.isDirectory() || meta.uid !== uid || (meta.mode & 0o077) ||
      protectedDirs.some(dir => within(data, dir) || within(dir, data))) throw badConfig();

  const run = join(data, "run");
  if (Buffer.byteLength(join(run, `${"0".repeat(16)}.sock`)) >= 104) throw badConfig();
  const discovery = join(run, "zeta-ws.json");
  const achillesHome = join(data, "achilles");
  const pages = join(achillesHome, "pages");
  const childEnv = {
    PATH: `${dirname(process.execPath)}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`,
    HOME: join(data, "home"), XDG_DATA_HOME: join(data, "xdg"), TMPDIR: join(data, "tmp"),
    ACHILLES_HOME: achillesHome, ZETA_HOME: join(data, "zeta"), ZETA_ACCOUNT_HOME: join(data, "accounts"),
  };
  const [app, control, ws] = ports;
  const appBin = join(release, ".venv/bin");
  const zetaBin = join(release, ".cache/zeta/.venv/bin");
  const appArgs = [join(appBin, "python"), join(appBin, "achilles"), "serve", "--host", loopback, "--port", String(app)];
  const zetaArgs = [join(zetaBin, "python"), join(zetaBin, "zeta"), "serve", "--port", String(control), "--ws", String(ws),
    "--ws-discovery", discovery, "--ws-origin", `http://${loopback}:${app}`, "--provider", provider, "--model", model];
  return {
    data, release, run, discovery, achillesHome, pages, childEnv, ports, appArgs, zetaArgs, origin, login, uid,
    key: digest(JSON.stringify([release, data, ports, origin, login, provider, model])),
    state: join(run, "state.json"), log: join(data, "last-event"),
  };
}

type Config = Awaited<ReturnType<typeof config>>;
type Row = { pid: number; started: string; command: string };
type State = { key: string; socket: string; processes: Row[] };
const snapshot = ({ pid, started, command }: ProcessIdentity): Row => ({ pid, started, command: digest(command) });
const groupArgs = (c: Config, args: string[]) =>
  [process.execPath, "--no-env-file", join(c.release, "scripts/hosted.ts"), "_child", c.data, ...args];
const isLeader = (current: ProcessIdentity, parent: number, args: string[]) =>
  current.parent === parent && current.pgid === current.pid && current.command === args.join(" ");
const socketPath = (c: Config, state: State) => join(c.run, `${state.socket}.sock`);

async function readState(c: Config): Promise<State | null> {
  const dir = await lstat(c.run).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!dir) return null;
  if (!dir.isDirectory() || dir.uid !== c.uid || (dir.mode & 0o077)) throw badState();
  try {
    const file = await open(c.state, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let state: State;
    try {
      const bytes = Buffer.alloc(2049);
      if (!(await file.stat()).isFile()) throw badState();
      const { bytesRead } = await file.read(bytes);
      if (bytesRead > 2048) throw badState();
      state = JSON.parse(bytes.subarray(0, bytesRead).toString());
    } finally { await file.close(); }
    if (state.key !== c.key || !/^[a-f0-9]{16}$/.test(state.socket) ||
        !Array.isArray(state.processes) || state.processes.length !== 3 ||
        new Set(state.processes.map(row => row.pid)).size !== 3) throw badState();
    const expected = [null, groupArgs(c, c.zetaArgs), groupArgs(c, c.appArgs)];
    for (const [i, saved] of state.processes.entries()) {
      const current = await processIdentity(saved.pid, "hosted");
      if (!current || !ownedProcessMatches(saved, snapshot(current)) ||
          (expected[i] && !isLeader(current, state.processes[0].pid, expected[i]!))) throw badState();
    }
    if (!(await lstat(socketPath(c, state))).isSocket()) throw badState();
    return state;
  } catch { throw badState(); }
}

function listen(server: Server, address: number | string) {
  return new Promise<void>((ok, fail) => {
    server.once("error", fail);
    const ready = () => { server.removeListener("error", fail); ok(); };
    if (typeof address === "number") server.listen(address, loopback, ready);
    else server.listen(address, ready);
  });
}

async function privateDir(path: string, uid: number) {
  await mkdir(path, { mode: 0o700, recursive: true });
  const meta = await lstat(path);
  if (!meta.isDirectory() || meta.uid !== uid || (meta.mode & 0o077)) throw badConfig();
}

async function publish(path: string, text: string) {
  // Readers never see partial state; rename also avoids following an old log symlink.
  const next = join(dirname(path), `next-${randomBytes(8).toString("hex")}`);
  await writeFile(next, text, { mode: 0o600, flag: "wx" });
  try { await rename(next, path); } catch (error) {
    await unlink(next).catch(() => {});
    throw error;
  }
}

const event = (c: Config, value: string) => publish(c.log, `${value}\n`);

// The group leader stays alive after the server exits so a failed server's group is still verifiable.
async function groupLeader(data: string, args: string[]) {
  let stop!: () => void;
  const stopping = new Promise<void>(ok => { stop = ok; });
  process.on("SIGTERM", stop);
  const hold = setInterval(() => {}, 1000);
  try {
    const child = Bun.spawn(args, {
      env: zetaEnv(process.env, { hostedRoot: data }), stdin: "ignore", stdout: "ignore", stderr: "ignore",
    });
    process.stdout.write("R");
    await child.exited;
    process.stdout.write("X");
    await stopping;
  } finally { clearInterval(hold); process.off("SIGTERM", stop); }
}

function ownChild(c: Config, args: string[], cwd: string, env: NodeJS.ProcessEnv, failed: () => void) {
  const argv = groupArgs(c, args);
  const leader = Bun.spawn(argv, { cwd, env: zetaEnv(env, { hostedRoot: c.data }), detached: true,
    stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  const output = leader.stdout.getReader();
  // Only the leader can write this pipe: R after spawn, X when the server exits.
  const ready = output.read().then(({ value }) => value?.length === 1 && value[0] === 82, () => false);
  void ready.then(async started => {
    if (started) await output.read().catch(() => {});
    failed();
  });
  const identity = processIdentity(leader.pid, "hosted").then(current => {
    if (!current || !isLeader(current, process.pid, argv)) throw new HostedError("hosted group did not start with the expected identity");
    return current;
  });
  return {
    pid: leader.pid,
    async started() {
      const current = await identity;
      const launched = await Promise.race([ready, new Promise<false>(ok => setTimeout(() => ok(false), 5000).unref())]);
      if (!launched) throw new HostedError("hosted server did not start");
      return current;
    },
    async terminate() {
      const saved = await identity.catch(() => null);
      const current = await processIdentity(leader.pid, "hosted");
      if (!saved || !current || !isLeader(current, process.pid, argv) || !ownedProcessMatches(saved, current)) return;
      try { process.kill(-leader.pid, "SIGTERM"); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    },
    release() { void output.cancel().catch(() => {}); leader.unref(); },
  };
}

async function stopChildren(children: ReturnType<typeof ownChild>[]) {
  const deadline = performance.now() + 10_000;
  await Promise.all(children.map(child => child.terminate()));
  const groups = new Set(children.map(child => child.pid));
  while (groups.size && performance.now() < deadline) {
    const ps = Bun.spawnSync(["/bin/ps", "-ax", "-o", "pgid=", "-o", "stat="], { env: { LC_ALL: "C" }, stderr: "ignore" });
    if (ps.exitCode !== 0) return false;
    const live = ps.stdout.toString().trim().split("\n").some(row => {
      const [pgid, status] = row.trim().split(/\s+/);
      return groups.has(Number(pgid)) && !status.startsWith("Z");
    });
    if (!live) return true;
    await Bun.sleep(50);
  }
  return !groups.size;
}

async function waitReady(c: Config, signal: AbortSignal) {
  const deadline = performance.now() + 30_000;
  const unavailable = () => new HostedError("hosted readiness failed");
  while (!signal.aborted && performance.now() < deadline) {
    const status = await new Promise<boolean | undefined>((ok, fail) => {
      const timeout = AbortSignal.any([signal, AbortSignal.timeout(1_000)]);
      const probe = request({ host: loopback, port: c.ports[0], path: "/ready", signal: timeout,
        headers: { "tailscale-user-login": c.login, origin: c.origin } }, async response => {
        try {
          const chunks: Buffer[] = [];
          let size = 0;
          for await (const chunk of response) {
            size += chunk.length;
            if (size > 1024) throw unavailable();
            chunks.push(chunk);
          }
          const body = JSON.parse(Buffer.concat(chunks).toString());
          const ready = body.ready;
          if (typeof ready !== "boolean" || response.statusCode !== (ready ? 200 : 503) ||
              !["connected", "unavailable"].includes(body.zeta) ||
              !["attached", "unavailable"].includes(body.fixed_session) ||
              !["supported", "unavailable"].includes(body.interaction) ||
              !["off", "joining", "live", "reconnecting", "degraded", "closed"].includes(body.relay) ||
              body.identity !== "configured" || !["available", "degraded"].includes(body.page_build_cleanup) ||
              !["available", "degraded"].includes(body.pages) ||
              ready !== (body.zeta === "connected" && body.fixed_session === "attached" &&
                body.interaction === "supported" && body.relay === "live")) throw unavailable();
          ok(ready);
        } catch { fail(unavailable()); }
      });
      probe.on("error", (error: NodeJS.ErrnoException) => {
        if (error.code === "ECONNREFUSED" || timeout.aborted) ok(undefined);
        else fail(unavailable());
      });
      probe.end();
    });
    if (status) return;
    await Bun.sleep(100);
  }
  throw unavailable();
}

async function supervise(c: Config) {
  process.umask(0o077);
  try { await mkdir(c.run, { mode: 0o700 }); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw badState();
    throw error;
  }
  const runtime = await lstat(c.run);
  let finish!: (reason: "stop" | "child-exit") => void;
  const done = new Promise<"stop" | "child-exit">(ok => { finish = ok; });
  const readiness = new AbortController();
  const stop = () => finish("stop");
  const control = createServer(socket => {
    // Bun can reject a successful connect if the peer sends FIN before connect completes.
    socket.setTimeout(stopTimeout, () => socket.destroy());
    socket.once("error", () => socket.destroy());
    socket.once("data", bytes => {
      if (bytes.toString() === stopRequest) socket.end("stopping\n", stop);
      else socket.destroy();
    });
  });
  const state: State = { key: c.key, socket: randomBytes(8).toString("hex"), processes: [] };
  const children: ReturnType<typeof ownChild>[] = [];
  let reason = "startup failed";
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  async function launch(args: string[], cwd: string, env: NodeJS.ProcessEnv) {
    const group = ownChild(c, args, cwd, env, () => finish("child-exit"));
    children.push(group);
    state.processes.push(snapshot(await group.started()));
  }
  try {
    try { await installHostedConfig(c.release, c.childEnv.ZETA_HOME, c.uid, c.origin); }
    catch { throw new HostedError("hosted policy unavailable or invalid"); }
    for (const port of c.ports) {
      const server = createServer(socket => socket.destroy());
      try { await listen(server, port); } catch { throw new HostedError("hosted loopback port is unavailable"); }
      await new Promise<void>(ok => server.close(() => ok()));
    }
    for (const dir of [c.childEnv.HOME, c.childEnv.XDG_DATA_HOME, c.childEnv.TMPDIR, c.achillesHome,
      c.childEnv.ZETA_HOME, c.childEnv.ZETA_ACCOUNT_HOME, c.pages]) await privateDir(dir, c.uid);
    const owner = await processIdentity(process.pid, "hosted");
    if (!owner) throw badState();
    state.processes.push(snapshot(owner));
    // Zeta freezes its launch project at serve startup, before the resident attaches.
    const project = Bun.spawn([...c.zetaArgs.slice(0, 2), "project", "init", c.pages,
      "--name", "achilles pages", "--scope", "directory"], {
      cwd: c.pages, env: zetaEnv(c.childEnv, { hostedRoot: c.data }),
      stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: 10_000,
    });
    if (await project.exited !== 0) throw new HostedError("hosted pages project unavailable");
    await launch(c.zetaArgs, c.pages, c.childEnv);
    await launch(c.appArgs, c.release, {
      ...c.childEnv, ACHILLES_ZETA_DISCOVERY: c.discovery, ACHILLES_HOSTED_ORIGIN: c.origin, ACHILLES_HOSTED_LOGIN: c.login,
      ACHILLES_HOSTED_ZETA_ORIGIN: `http://${loopback}:${c.ports[0]}`,
    });
    const startup = await Promise.race([waitReady(c, readiness.signal).then(() => "ready" as const), done]);
    if (startup === "ready") {
      await listen(control, socketPath(c, state));
      await publish(c.state, JSON.stringify(state));
      await event(c, "running");
    }
    const outcome = await done;
    reason = outcome === "stop" ? "stopped" : "hosted child exited";
    if (outcome !== "stop") throw new HostedError(reason);
  } finally {
    readiness.abort();
    control.close();
    try {
      if (!await stopChildren(children)) {
        await event(c, "shutdown incomplete; state retained");
        throw new HostedError("hosted shutdown incomplete; state retained");
      }
      try {
        const dir = await lstat(c.run);
        if (!dir.isDirectory() || dir.dev !== runtime.dev || dir.ino !== runtime.ino ||
            dir.uid !== c.uid || (dir.mode & 0o077)) throw badState();
        // Zeta unlocks and closes this file without removing it.
        const lock = `${c.discovery}.lock`;
        const meta = await lstat(lock).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        });
        if (meta) {
          if (!meta.isFile() || meta.uid !== c.uid || meta.nlink !== 1) throw badState();
          await unlink(lock);
        }
        for (const path of [c.discovery, socketPath(c, state), c.state]) await rm(path, { force: true });
        await rmdir(c.run);
      } catch {
        const failure = "hosted runtime cleanup failed";
        await event(c, failure).catch(() => {});
        throw new HostedError(failure);
      }
      await event(c, reason);
    } finally {
      for (const child of children) child.release();
      process.off("SIGTERM", stop);
      process.off("SIGINT", stop);
    }
  }
}

async function requestStop(path: string) {
  await new Promise<void>((ok, fail) => {
    const socket = createConnection(path);
    socket.setTimeout(stopTimeout, () => socket.destroy(badState()));
    socket.once("connect", () => socket.write(stopRequest));
    socket.once("error", fail);
    socket.once("data", () => { socket.destroy(); ok(); });
    socket.once("end", () => fail(badState()));
  });
}

async function main() {
  const [action, ...rest] = process.argv.slice(2);
  if (action === "_child") return await groupLeader(rest[0], rest.slice(1));
  if (rest.length || !["run", "status", "stop"].includes(action)) throw new HostedError("usage: bun --no-env-file scripts/hosted.ts run|status|stop");
  const c = await config();
  if (action === "run") return await supervise(c);
  const state = await readState(c);
  if (action === "stop" && state) await requestStop(socketPath(c, state));
  console.log(!state ? "stopped" : action === "stop" ? "stopping" : "running");
}

if (import.meta.main) {
  try { await main(); } catch (error) {
    console.error(error instanceof HostedError ? error.message : "hosted operation failed");
    process.exitCode = 1;
  }
}
