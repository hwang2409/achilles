import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { createConnection, createServer, type Server } from "node:net";
import { userInfo } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ownedProcessMatches, processIdentity, type ProcessIdentity } from "./processOwnership";
import { zetaEnv } from "./zetaEnv";

class HostedError extends Error {}
const badConfig = () => new HostedError("invalid hosted configuration");
const badState = () => new HostedError("hosted state is incomplete, stale, or does not match this release/configuration");
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const loopback = "127.0.0.1";

async function config() {
  const env = process.env;
  const path = env.ACHILLES_HOSTED_DATA ?? "";
  const origin = env.ACHILLES_HOSTED_ORIGIN ?? "";
  const login = env.ACHILLES_HOSTED_LOGIN ?? "";
  const url = URL.parse(origin);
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
    "--ws-discovery", discovery, "--ws-origin", `http://${loopback}:${app}`];
  return {
    data, release, run, discovery, achillesHome, pages, childEnv, ports, appArgs, zetaArgs, origin, login, uid,
    key: digest(JSON.stringify([release, data, ports, origin, login])),
    state: join(run, "state.json"), log: join(data, "last-event"),
  };
}

type Config = Awaited<ReturnType<typeof config>>;
type Row = { pid: number; started: string; command: string };
type State = { key: string; socket: string; processes: Row[] };
const snapshot = ({ pid, started, command }: ProcessIdentity): Row => ({ pid, started, command: digest(command) });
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
    const expected = [null, c.zetaArgs, c.appArgs];
    for (const [i, saved] of state.processes.entries()) {
      const current = await processIdentity(saved.pid, "hosted");
      if (!current || !ownedProcessMatches(saved, snapshot(current)) ||
          (expected[i] && (current.parent !== state.processes[0].pid || current.command !== expected[i]!.join(" ")))) throw badState();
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

async function publish(c: Config, path: string, text: string) {
  // Readers never see partial state; rename also avoids following an old log symlink.
  const next = join(c.run, "next");
  await writeFile(next, text, { mode: 0o600, flag: "wx" });
  await rename(next, path);
}

const event = (c: Config, value: string) => publish(c, c.log, `${value}\n`);

async function supervise(c: Config) {
  process.umask(0o077);
  try { await mkdir(c.run, { mode: 0o700 }); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw badState();
    throw error;
  }
  let finish!: (reason: "stop" | "child-exit") => void;
  const done = new Promise<"stop" | "child-exit">(ok => { finish = ok; });
  const stop = () => finish("stop");
  const control = createServer(socket => { stop(); socket.end("stopping\n"); });
  const state: State = { key: c.key, socket: randomBytes(8).toString("hex"), processes: [] };
  const children: { child: Bun.Subprocess; identity: ProcessIdentity | null; exited: boolean }[] = [];
  let reason = "startup failed";
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  async function launch(args: string[], cwd: string, env: NodeJS.ProcessEnv) {
    const child = Bun.spawn(args, { cwd, env: zetaEnv(env, { hostedRoot: c.data }), stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    const owned = { child, identity: null as ProcessIdentity | null, exited: false };
    children.push(owned);
    void child.exited.then(() => { owned.exited = true; finish("child-exit"); });
    const current = await processIdentity(child.pid, "hosted");
    if (!current || current.parent !== process.pid || current.command !== args.join(" ")) throw new HostedError("hosted child did not start with the expected identity");
    owned.identity = current;
    state.processes.push(snapshot(current));
  }
  try {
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
    await launch(c.zetaArgs, c.pages, c.childEnv);
    await launch(c.appArgs, c.release, {
      ...c.childEnv, ACHILLES_ZETA_DISCOVERY: c.discovery, ACHILLES_HOSTED_ORIGIN: c.origin, ACHILLES_HOSTED_LOGIN: c.login,
    });
    await listen(control, socketPath(c, state));
    await event(c, "running (processes only)");
    await publish(c, c.state, JSON.stringify(state));
    const outcome = await done;
    reason = outcome === "stop" ? "stopped" : "hosted child exited";
    if (outcome !== "stop") throw new HostedError(reason);
  } finally {
    control.close();
    try {
      // Signal the live child handles, never a PID loaded from disk or an inferred group.
      for (const owned of children) {
        if (owned.exited || !owned.identity) continue;
        const current = await processIdentity(owned.child.pid, "hosted");
        if (!owned.exited && current?.parent === process.pid && ownedProcessMatches(owned.identity, current)) owned.child.kill("SIGTERM");
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const stopped = await Promise.race([
        Promise.all(children.map(({ child }) => child.exited)).then(() => true),
        new Promise<false>(ok => { timer = setTimeout(() => ok(false), 10_000); }),
      ]).finally(() => clearTimeout(timer));
      if (!stopped) {
        await event(c, "shutdown incomplete; state retained");
        throw new HostedError("hosted shutdown incomplete; state retained");
      }
      await event(c, reason);
      for (const path of [c.state, c.discovery, socketPath(c, state)]) await rm(path, { force: true });
      await rmdir(c.run);
    } finally {
      for (const { child } of children) child.unref();
      process.off("SIGTERM", stop);
      process.off("SIGINT", stop);
    }
  }
}

async function requestStop(path: string) {
  await new Promise<void>((ok, fail) => {
    const socket = createConnection(path);
    socket.setTimeout(2_000, () => socket.destroy(badState()));
    socket.once("error", fail);
    socket.once("data", () => { socket.destroy(); ok(); });
    socket.once("end", () => fail(badState()));
  });
}

async function main() {
  const [action, ...rest] = process.argv.slice(2);
  if (rest.length || !["run", "status", "stop"].includes(action)) throw new HostedError("usage: bun --no-env-file scripts/hosted.ts run|status|stop");
  const c = await config();
  if (action === "run") return await supervise(c);
  const state = await readState(c);
  if (action === "stop" && state) await requestStop(socketPath(c, state));
  console.log(!state ? "stopped" : action === "stop" ? "stopping" : "running (processes only)");
}

if (import.meta.main) {
  try { await main(); } catch (error) {
    console.error(error instanceof HostedError ? error.message : "hosted operation failed");
    process.exitCode = 1;
  }
}
