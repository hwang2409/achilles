import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { cp, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { dirname, join } from "node:path";
import { processIdentity } from "./processOwnership";

const source = import.meta.dir;
const sentinels = {
  FIXTURE_TOKEN: "[redacted fixture token]", FIXTURE_KEY: "[redacted fixture key]",
  FIXTURE_SECRET: "[redacted fixture secret]", NM_FIXTURE: "[redacted fixture nm]",
};
const raw = "synthetic raw child error";
const childScript = `
import { basename, join } from 'node:path';
const name = basename(process.argv[1]);
const path = join(process.env.ACHILLES_HOME, name);
if (name === 'zeta' && process.argv[2] === 'project') process.exit(0);
if (name === 'zeta') await Bun.write(process.argv[process.argv.indexOf('--ws-discovery') + 1] + '.lock', '');
process.on('SIGTERM', () => { require('node:fs').writeFileSync(path + '.term', 'term'); process.exit(0); });
process.on('SIGUSR1', () => process.exit(7));
console.error(${JSON.stringify(raw)} + '!'.repeat(100_000));
console.log(${JSON.stringify(raw)});
const descendant = Bun.spawn(['/bin/sleep', '12'], { stdout: 'ignore', stderr: 'ignore' });
await Bun.write(path + '.fixture', JSON.stringify({ env: process.env, argv: process.argv.slice(2), pid: process.pid, descendant: descendant.pid }));
if (name === 'achilles') Bun.serve({ hostname: '127.0.0.1', port: Number(process.argv.at(-1)),
  async fetch(req) {
    if (new URL(req.url).pathname !== '/ready' || req.headers.get('origin') !== process.env.ACHILLES_HOSTED_ORIGIN ||
        req.headers.get('tailscale-user-login') !== process.env.ACHILLES_HOSTED_LOGIN) return new Response(null, { status: 403 });
    const ready = !await Bun.file(path + '.hold').exists();
    return Response.json({ ready, zeta: 'connected', fixed_session: 'attached', interaction: 'supported',
      relay: ready ? 'live' : 'joining', identity: 'configured', page_build_cleanup: 'degraded', pages: 'degraded' },
      { status: ready ? 200 : 503 });
  },
});
setInterval(() => {}, 1000);
`;

async function portReservation() {
  const server = createServer();
  await new Promise<void>((ok, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", ok);
  });
  const { port } = server.address() as { port: number };
  return { port, close: () => new Promise<void>(ok => server.close(() => ok())) };
}

async function fixture(fn: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  const base = await realpath(await mkdtemp("/tmp/ach-a1-"));
  try { await fn(await setup(base)); } finally { await rm(base, { recursive: true, force: true }); }
}

async function setup(base: string) {
  const data = join(base, "data");
  const release = join(base, "release");
  const achillesHome = join(data, "achilles");
  await mkdir(data, { mode: 0o700 });
  const scripts = join(release, "scripts");
  await mkdir(scripts, { recursive: true });
  for (const name of ["hosted", "hostedPolicy", "stop", "processOwnership", "zetaEnv"]) await cp(join(source, `${name}.ts`), join(scripts, `${name}.ts`));
  await cp(join(source, "../config"), join(release, "config"), { recursive: true });
  for (const path of [join(release, ".venv/bin/achilles"), join(release, ".cache/zeta/.venv/bin/zeta")]) {
    await mkdir(dirname(path), { recursive: true });
    await symlink(process.execPath, join(dirname(path), "python"));
    await writeFile(path, childScript);
  }
  const reservations = await Promise.all(Array.from({ length: 3 }, portReservation));
  const [app, control, ws] = reservations.map(({ port }) => String(port));
  await Promise.all(reservations.map(p => p.close()));
  const env = {
    HOME: join(base, "parent"), XDG_DATA_HOME: join(base, "parent-xdg"), ACHILLES_HOME: join(base, "parent-achilles"),
    ZETA_HOME: join(base, "parent-zeta"), ACHILLES_HOSTED_DATA: data,
    ACHILLES_HOSTED_APP_PORT: app, ACHILLES_HOSTED_ZETA_PORT: control, ACHILLES_HOSTED_ZETA_WS_PORT: ws,
    ACHILLES_HOSTED_PROVIDER: "codex", ACHILLES_HOSTED_MODEL: "synthetic-model",
    ACHILLES_HOSTED_ORIGIN: "https://hosted.example.test", ACHILLES_HOSTED_LOGIN: "operator@example.test", ...sentinels,
  };
  const options = { env, cwd: release, stdout: "pipe" as const, stderr: "pipe" as const, timeout: 15_000 };
  const doc = await readFile(join(source, "../docs/hosted.md"), "utf8");
  const commands = doc.split("```sh\n")[1].split("```")[0].trim().split("\n");
  const spawn = (action: string, extra: Record<string, string> = {}, from = scripts) =>
    Bun.spawn(["/bin/sh", "-c", `exec ${commands.find(line => line.endsWith(` ${action}`))}`], {
      ...options, env: { ...env, ...extra, bun: process.execPath, release: dirname(from) },
    });
  return { base, data, achillesHome, release, scripts, options, env, spawn, state: join(data, "run/state.json"), log: join(data, "last-event") };
}

async function result(child: ReturnType<Awaited<ReturnType<typeof setup>>["spawn"]>) {
  const [exit, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { exit, out, err };
}

async function running(f: Awaited<ReturnType<typeof setup>>) {
  for (let i = 0; i < 100; i++) {
    if (await Bun.file(f.state).exists() && await Bun.file(join(f.achillesHome, "achilles.fixture")).exists() &&
        await Bun.file(join(f.achillesHome, "zeta.fixture")).exists()) return;
    await Bun.sleep(25);
  }
  throw new Error("fixture children did not start");
}

async function childFixture(f: Awaited<ReturnType<typeof setup>>, bin: string) {
  return JSON.parse(await readFile(join(f.achillesHome, `${bin}.fixture`), "utf8")) as {
    env: Record<string, string>; argv: string[]; pid: number; descendant: number;
  };
}

function alive(pid: number) {
  const row = Bun.spawnSync(["/bin/ps", "-p", String(pid), "-o", "stat="]);
  return row.exitCode === 0 && !row.stdout.toString().trim().startsWith("Z");
}

test("hosted allowlists child env and keeps state and logs bounded; dev and hosted stop are disjoint", async () => {
  await fixture(async f => {
    const runner = f.spawn("run");
    const dev = Bun.spawn(["/bin/sleep", "30"], { ...f.options });
    try {
      await running(f).catch(async error => { if (runner.exitCode !== null) throw new Error((await result(runner)).err); throw error; });
      const artifacts = [await readFile(f.state, "utf8")];
      const common = {
        HOME: join(f.data, "home"), XDG_DATA_HOME: join(f.data, "xdg"), TMPDIR: join(f.data, "tmp"), ACHILLES_HOME: f.achillesHome,
        ZETA_HOME: join(f.data, "zeta"), ZETA_ACCOUNT_HOME: join(f.data, "accounts"),
        PATH: `${dirname(process.execPath)}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`,
      };
      for (const bin of ["zeta", "achilles"]) {
        const child = await childFixture(f, bin);
        const discovery = join(f.data, "run/zeta-ws.json");
        expect(child.env).toEqual(bin === "zeta" ? common : {
          ...common, ACHILLES_ZETA_DISCOVERY: discovery, ACHILLES_HOSTED_ZETA_ORIGIN: `http://127.0.0.1:${f.env.ACHILLES_HOSTED_APP_PORT}`,
          ACHILLES_HOSTED_ORIGIN: f.env.ACHILLES_HOSTED_ORIGIN, ACHILLES_HOSTED_LOGIN: f.env.ACHILLES_HOSTED_LOGIN,
        });
        expect(child.argv).toEqual(bin === "zeta" ? ["serve", "--port", f.env.ACHILLES_HOSTED_ZETA_PORT, "--ws", f.env.ACHILLES_HOSTED_ZETA_WS_PORT,
          "--ws-discovery", discovery, "--ws-origin", `http://127.0.0.1:${f.env.ACHILLES_HOSTED_APP_PORT}`, "--provider", "codex", "--model", "synthetic-model"] :
          ["serve", "--host", "127.0.0.1", "--port", f.env.ACHILLES_HOSTED_APP_PORT]);
        artifacts.push(JSON.stringify(child.argv));
      }
      expect(artifacts[0].length).toBeLessThan(2048);
      expect(await result(f.spawn("status"))).toEqual({ exit: 0, out: "running\n", err: "" });
      const devDir = join(f.release, ".cache/dev");
      await mkdir(devDir, { recursive: true });
      const devState = join(devDir, "achilles.json");
      const devIdentity = await processIdentity(dev.pid, "stop");
      expect(devIdentity).not.toBeNull();
      await writeFile(devState, JSON.stringify(devIdentity));
      // Dev stop must leave both hosted children alone.
      const stoppedDev = await result(Bun.spawn([process.execPath, "--no-env-file", join(f.scripts, "stop.ts")], f.options));
      expect(stoppedDev).toEqual({ exit: 0, out: `stopped achilles (pid ${dev.pid})\n`, err: "" });
      expect(await dev.exited).not.toBe(0);
      expect((await result(f.spawn("status"))).exit).toBe(0);
      // A second dev fixture must survive hosted stop, even with a valid dev record.
      const nextDev = Bun.spawn(["/bin/sleep", "30"], { ...f.options, detached: true });
      try {
        await writeFile(devState, JSON.stringify(await processIdentity(nextDev.pid, "stop")));
        expect(await result(f.spawn("stop"))).toEqual({ exit: 0, out: "stopping\n", err: "" });
        expect(await result(runner)).toEqual({ exit: 0, out: "", err: "" });
        expect(nextDev.exitCode).toBeNull();
        expect(await Bun.file(devState).exists()).toBe(true);
        for (const bin of ["zeta", "achilles"]) {
          expect(await readFile(join(f.achillesHome, `${bin}.term`), "utf8")).toBe("term");
          expect(alive((await childFixture(f, bin)).descendant), `${bin} descendant survived normal stop`).toBe(false);
        }
        expect(await result(f.spawn("status"))).toEqual({ exit: 0, out: "stopped\n", err: "" });
      } finally { nextDev.kill(); await nextDev.exited; }
      const log = await readFile(f.log, "utf8");
      expect(log).toBe("stopped\n");
      artifacts.push(log);
      for (const value of [...Object.values(sentinels), raw]) expect(artifacts.join("\n")).not.toContain(value);
    } finally {
      if (runner.exitCode === null) runner.kill("SIGTERM");
      if (dev.exitCode === null) dev.kill();
      await Promise.all([runner.exited, dev.exited]);
    }
  });
}, 20_000);

test("hosted control requires a stop request after connecting", async () => {
  await fixture(async f => {
    const runner = f.spawn("run");
    try {
      await running(f);
      const { socket } = JSON.parse(await readFile(f.state, "utf8"));
      const reply = await new Promise<string>((ok, fail) => {
        const peer = createConnection({ path: join(f.data, `run/${socket}.sock`), signal: AbortSignal.timeout(2_000) },
          () => peer.end());
        let text = "";
        peer.setEncoding("utf8");
        peer.on("data", chunk => { text += chunk; });
        peer.once("error", fail);
        peer.once("close", () => ok(text));
      });
      expect(reply).toBe("");
      expect(await result(f.spawn("status"))).toEqual({ exit: 0, out: "running\n", err: "" });
      expect(await result(f.spawn("stop"))).toEqual({ exit: 0, out: "stopping\n", err: "" });
      expect(await result(runner)).toEqual({ exit: 0, out: "", err: "" });
    } finally { if (runner.exitCode === null) runner.kill("SIGTERM"); await runner.exited; }
  });
});

test("hosted shutdown retains evidence when the discovery lock is a directory", async () => {
  await fixture(async f => {
    const runner = f.spawn("run");
    try {
      await running(f);
      const lock = join(f.data, "run/zeta-ws.json.lock");
      await rm(lock);
      await mkdir(lock);
      const evidence = join(lock, "evidence");
      await writeFile(evidence, "retained");
      expect(await result(f.spawn("stop"))).toEqual({ exit: 0, out: "stopping\n", err: "" });
      expect(await result(runner)).toEqual({ exit: 1, out: "", err: "hosted runtime cleanup failed\n" });
      expect(await readFile(evidence, "utf8")).toBe("retained");
      expect(await Bun.file(f.state).exists()).toBe(true);
      expect(await readFile(f.log, "utf8")).toBe("hosted runtime cleanup failed\n");
      expect((await result(f.spawn("status"))).exit).toBe(1);
    } finally {
      if (runner.exitCode === null) runner.kill("SIGTERM");
      await runner.exited;
    }
  });
}, 20_000);

test("occupied ports and stale, reused, malformed or foreign identities fail closed", async () => {
  await fixture(async f => {
    const occupied = await portReservation();
    try {
      expect(await result(f.spawn("run", { ACHILLES_HOSTED_APP_PORT: String(occupied.port) }))).toEqual({
        exit: 1, out: "", err: "hosted loopback port is unavailable\n",
      });
      expect(await Bun.file(join(f.achillesHome, "zeta.fixture")).exists()).toBe(false);
    } finally { await occupied.close(); }
    const runner = f.spawn("run");
    const foreign = Bun.spawn(["/bin/sleep", "30"], f.options);
    try {
      await running(f);
      const original = await readFile(f.state, "utf8");
      const changed = (row: object) => {
        const state = JSON.parse(original);
        Object.assign(state.processes[1], row);
        return JSON.stringify(state);
      };
      const other = (await processIdentity(foreign.pid, "hosted"))!;
      const stateCases = ["{", "x".repeat(2049), changed({ pid: 2147483647 }), changed({ started: "old start" }),
        changed({ command: "wrong command" }), changed({ ...other, command: createHash("sha256").update(other.command).digest("hex") })];
      for (const state of stateCases) {
        await writeFile(f.state, state);
        for (const action of ["run", "status", "stop"]) expect((await result(f.spawn(action))).exit).toBe(1);
        expect(foreign.exitCode).toBeNull();
        expect(runner.exitCode).toBeNull();
      }
      await writeFile(f.state, original);
      const otherScripts = join(f.base, "other-release/scripts");
      await cp(f.scripts, otherScripts, { recursive: true });
      for (const action of ["run", "status", "stop"]) expect((await result(f.spawn(action, {}, otherScripts))).exit).toBe(1);
      expect((await result(f.spawn("run"))).exit).toBe(1);
      expect((await result(f.spawn("status"))).out).toBe("running\n");
      runner.kill("SIGTERM");
      expect((await result(runner)).exit).toBe(0);
      expect(foreign.exitCode).toBeNull();
    } finally {
      if (runner.exitCode === null) runner.kill("SIGTERM");
      if (foreign.exitCode === null) foreign.kill();
      await Promise.all([runner.exited, foreign.exited]);
    }
  });
}, 20_000);

test("a child failure stops both groups, but leaves a foreign group running", async () => {
  await fixture(async f => {
    const runner = f.spawn("run");
    const foreign = Bun.spawn(["/bin/sleep", "30"], { ...f.options, detached: true });
    try {
      await running(f);
      const zeta = await childFixture(f, "zeta");
      const app = await childFixture(f, "achilles");
      process.kill(zeta.pid, "SIGUSR1");
      expect(await result(runner)).toEqual({ exit: 1, out: "", err: "hosted child exited\n" });
      expect(await readFile(join(f.achillesHome, "achilles.term"), "utf8")).toBe("term");
      expect(await readFile(f.log, "utf8")).toBe("hosted child exited\n");
      expect(await Bun.file(f.state).exists()).toBe(false);
      expect(alive(zeta.descendant), "failed child descendant survived").toBe(false);
      expect(alive(app.descendant), "peer descendant survived").toBe(false);
      expect(alive(foreign.pid)).toBe(true);
    } finally {
      if (runner.exitCode === null) runner.kill("SIGTERM");
      if (foreign.exitCode === null) foreign.kill();
      await Promise.all([runner.exited, foreign.exited]);
    }
  });
}, 20_000);

for (const policy of [null, "bad TOML = [", "yolo = false"]) {
  test(`hosted refuses missing or invalid policy: ${policy}`, async () => {
    await fixture(async f => {
      const path = join(f.release, "config/hosted-settings.toml");
      if (policy === null) await rm(path);
      else await writeFile(path, policy);
      const runner = f.spawn("run");
      try {
        await Promise.race([runner.exited, running(f)]);
        expect(await Bun.file(join(f.achillesHome, "zeta.fixture")).exists(), "Zeta launched without a valid policy").toBe(false);
        expect((await result(runner)).exit).toBe(1);
      } finally { if (runner.exitCode === null) runner.kill("SIGTERM"); await runner.exited; }
    });
  });
}

test("hosted status does not publish running before authenticated readiness", async () => {
  await fixture(async f => {
    await mkdir(f.achillesHome, { mode: 0o700 });
    const hold = join(f.achillesHome, "achilles.hold");
    await writeFile(hold, "hold");
    const runner = f.spawn("run");
    try {
      const deadline = performance.now() + 2500;
      while (!await Bun.file(join(f.achillesHome, "achilles.fixture")).exists()) {
        if (performance.now() > deadline) throw new Error("Achilles child did not launch");
        await Bun.sleep(25);
      }
      expect((await result(f.spawn("status"))).out, "status reported running without readiness").not.toMatch(/^running/m);
      await rm(hold);
      await running(f);
      expect((await result(f.spawn("status"))).out).toBe("running\n");
    } finally { if (runner.exitCode === null) runner.kill("SIGTERM"); await runner.exited; }
  });
});

test("the supervisor owns private settings and MCP config and refuses edits or links", async () => {
  await fixture(async f => {
    const path = join(f.data, "zeta/settings.toml");
    const mcp = join(f.data, "zeta/mcp.json");
    const runner = f.spawn("run");
    try {
      await running(f);
      expect(await readFile(path)).toEqual(await readFile(join(f.release, "config/hosted-settings.toml")));
      const ownedMcp = await readFile(mcp, "utf8");
      expect(JSON.parse(ownedMcp)).toEqual({ servers: { achilles: {
        transport: "streamable-http", url: `${f.env.ACHILLES_HOSTED_ORIGIN}/mcp/`,
      } } });
      expect((await lstat(mcp)).mode & 0o777).toBe(0o600);
      expect((await lstat(path)).mode & 0o777).toBe(0o600);
      expect(await result(f.spawn("stop"))).toEqual({ exit: 0, out: "stopping\n", err: "" });
      expect((await result(runner)).exit).toBe(0);
      const changed = ownedMcp.replace(f.env.ACHILLES_HOSTED_ORIGIN, "https://different.example.test");
      await writeFile(mcp, changed);
      expect(await result(f.spawn("run"))).toMatchObject({ exit: 1, err: "hosted policy unavailable or invalid\n" });
      expect(await readFile(mcp, "utf8")).toBe(changed);
      await rm(mcp);
      await symlink(path, mcp);
      expect(await result(f.spawn("run"))).toMatchObject({ exit: 1, err: "hosted policy unavailable or invalid\n" });
      await rm(mcp);
      await writeFile(path, "yolo = true\n");
      expect(await result(f.spawn("run"))).toMatchObject({ exit: 1, err: "hosted policy unavailable or invalid\n" });
      expect(await readFile(path, "utf8")).toBe("yolo = true\n");
      await rm(path);
      await symlink(join(f.release, "config/hosted-settings.toml"), path);
      expect(await result(f.spawn("run"))).toMatchObject({ exit: 1, err: "hosted policy unavailable or invalid\n" });
    } finally { if (runner.exitCode === null) runner.kill("SIGTERM"); await runner.exited; }
  });
});
