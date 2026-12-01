import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { controlSnapshot, createFrameRing, createGateWait, diagnostic, redactArtifact } from "../gate-diagnostics";
import { freeGatePort } from "../gate-port";

/** The repository root (this file is scripts/gate/harness.ts). */
export const root = new URL("../..", import.meta.url).pathname;
/** The pinned zeta checkout the gates run. */
export const zeta = process.env.ZETA_CHECKOUT ?? join(root, ".cache/zeta");
export const zetaRef = (await readFile(join(root, "zeta.rev"), "utf8")).trim();
if (!/^[0-9a-f]{40}$/.test(zetaRef))
  throw new Error("zeta.rev must contain one sha");

/**
 * The UI-agnostic part of the real-zeta gates: one temp dir with its homes, child processes and their logs, waits,
 * achilles start on a free port, and failure artifacts with every known token redacted. The old gate
 * (scripts/real-zeta-gate.ts) and the new-UI gate (scripts/gate/main.ts) both build on it. `port` and `origin` are set
 * by the first `startAchilles(..., initial = true)`; a restart keeps them. `cleanup` ends the run: it closes the browser,
 * stops every child, removes the temp dir, and writes the artifacts unless the gate passed.
 */
export async function createHarness() {
  const temp = await mkdtemp(join(tmpdir(), "achilles-v3-"));
  const zetaHome = join(temp, "z");
  const achillesHome = join(temp, "achilles-home");
  const ownDiscovery = join(achillesHome, "run/serve.json");
  const sharedDiscovery = join(zetaHome, "run/serve.ws.json");
  const cwd = join(temp, "cwd");
  const control = join(temp, "control.json");
  const configuredPort = process.env.GATE_PORT;
  let port!: number;
  let origin!: string;
  const screenshotDir = process.env.SCREENSHOT_DIR;
  if (screenshotDir) await mkdir(screenshotDir, { recursive: true });
  const children: ChildProcess[] = [];
  const logs = new Map<ChildProcess, string>();
  const secrets: string[] = [];
  // Failure logs must not overwrite a concurrent run's diagnostics.
  const artifactDir = process.env.GATE_ARTIFACT_DIR ?? join(root, ".cache/gate-artifacts", basename(temp));
  const artifactSecrets: string[] = [];
  const artifactLogs: { name: string; lines: [string, string][]; partial: { stdout: string; stderr: string } }[] = [];
  const frameLog: [string, number, string, string][] = [];
  const artifactNotes: [string, string][] = [];
  const writeArtifacts = async () => {
    await rm(artifactDir, { recursive: true, force: true });
    await mkdir(artifactDir, { recursive: true });
    const now = new Date().toISOString();
    const all = [...secrets, ...artifactSecrets];
    const safe = ([time, line]: [string, string]) => `${time} ${redactArtifact(line, all)}`;
    for (const log of artifactLogs)
      await writeFile(join(artifactDir, `${log.name}.log`), [...log.lines, ...Object.values(log.partial).filter(Boolean).map((line) => [now, line] as [string, string])].map(safe).join("\n") + "\n");
    if (artifactNotes.length) await writeFile(join(artifactDir, "notes.log"), artifactNotes.map(safe).join("\n") + "\n");
    await writeFile(join(artifactDir, "frames.log"), frameLog.map(([time, socket, direction, payload]) => `${time} socket=${socket} ${direction} ${redactArtifact(payload, all)}`).join("\n") + "\n");
    console.error(`gate artifacts written to ${artifactDir}`);
  };
  // every token field of a discovery file the gate reads goes into the artifact redaction list at once.
  // the gate reads the scripted server's file before each SIGTERM, so every restarted server's tokens are listed.
  const readDiscovery = async (path: string) => {
    const document = JSON.parse(await Bun.file(path).text());
    for (const [key, value] of Object.entries(document)) if (/token/i.test(key) && typeof value === "string") artifactSecrets.push(value);
    return document;
  };
  // a pre-kill read is diagnostics only: a missing or partial file adds a note and never fails or masks the gate.
  const listTokens = (path: string) => readDiscovery(path).catch((error) => { artifactNotes.push([new Date().toISOString(), `discovery read failed before SIGTERM: ${error}`]); });
  const redact = (text: string) => diagnostic(text, secrets);
  const safeControl = async () => {
    try { return controlSnapshot(await Bun.file(control).text(), secrets); }
    catch (error) { return `<control missing: ${redactArtifact(String(error), secrets)}>`; }
  };
  const frameRing = createFrameRing();
  const gateWait = createGateWait(
    frameRing.snapshot,
    async () => await safeControl(),
  );
  const start = (
    command: string,
    args: string[],
    env: NodeJS.ProcessEnv,
    cwdArg = root,
  ) => {
    const child = spawn(command, args, {
      cwd: cwdArg,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.push(child);
    logs.set(child, "");
    const kinds: [string, (arg: string) => boolean][] = [["achilles", (arg) => arg === "achilles"], ["zeta-serve", (arg) => arg === "serve"], ["real-zeta-server", (arg) => arg.endsWith("real-zeta-server.py")]];
    const kind = kinds.find(([, match]) => args.some(match))?.[0] ?? "helper";
    const log = { name: `${kind}-${artifactLogs.filter((entry) => entry.name.startsWith(`${kind}-`)).length + 1}`, lines: [] as [string, string][], partial: { stdout: "", stderr: "" } };
    artifactLogs.push(log);
    // one partial line per stream, so interleaved output never joins two half-lines.
    const stamp = (stream: keyof typeof log.partial) => (data: Buffer) => {
      const lines = (log.partial[stream] + data).split("\n");
      log.partial[stream] = lines.pop()!;
      const time = new Date().toISOString();
      for (const line of lines) log.lines.push([time, line]);
    };
    child.stdout?.on("data", stamp("stdout"));
    child.stderr?.on("data", stamp("stderr"));
    child.stdout?.on("data", (data) => logs.set(child, logs.get(child)! + data));
    child.stderr?.on("data", (data) => logs.set(child, logs.get(child)! + data));
    return child;
  };
  const waitFor = (check: () => Promise<boolean>, label: string) => gateWait(async () => {
    for (let i = 0; i < 300; i++) {
      if (await check()) return;
      await Bun.sleep(100);
    }
    throw new Error(`timed out waiting for ${label}`);
  });
  const waitForExit = (child: ChildProcess, timeoutMs: number) =>
    new Promise<boolean>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve(true);
      let timer: ReturnType<typeof setTimeout>;
      const onExit = () => {
        clearTimeout(timer);
        resolve(true);
      };
      timer = setTimeout(() => {
        child.removeListener("exit", onExit);
        resolve(false);
      }, timeoutMs);
      child.once("exit", onExit);
    });
  const startAchilles = async (env: NodeJS.ProcessEnv, label: string, initial = false) => {
    for (let attempt = 0; ; attempt++) {
      if (initial) {
        port = configuredPort === undefined ? await freeGatePort() : Number(configuredPort);
        origin = `http://127.0.0.1:${port}`;
      }
      const child = start("uv", ["run", "achilles", "serve", "--host", "127.0.0.1", "--port", String(port)], {
        ...env, ZETA_PROOF_ORIGIN: origin,
      });
      const exited = () => child.exitCode !== null || child.signalCode !== null;
      // A different listener can answer HTTP if it takes the port after the probe.
      await waitFor(async () => exited() || (logs.get(child)!.includes("Uvicorn running on") &&
        await fetch(origin).then((r) => r.ok, () => false)), label);
      if (!exited()) return child;
      const collision = /EADDRINUSE|address already in use/i.test(logs.get(child)!);
      if (configuredPort !== undefined || !collision || attempt >= 4)
        throw new Error(`${label} exited during startup: ${redact(logs.get(child)!)}`);
      // Restarts must retain the origin used by the browser and Zeta.
      if (!initial) await Bun.sleep(100);
    }
  };

  const cleanup = async (passed: boolean, browser?: { close(): Promise<unknown> }) => {
    // the last live server's tokens, read before shutdown and rm(temp) remove its discovery file.
    for (const path of [ownDiscovery, sharedDiscovery]) await readDiscovery(path).catch(() => {});
    try {
      await browser?.close().catch(() => {});
      for (const child of children) child.kill("SIGTERM");
      await Promise.all(
        children.map(
          (child) =>
            new Promise<void>((resolve, reject) => {
              if (child.exitCode !== null || child.signalCode !== null) return resolve();
              const timer = setTimeout(
                () => reject(new Error("child did not exit after SIGTERM")),
                5000,
              );
              child.once("exit", () => {
                clearTimeout(timer);
                resolve();
              });
            }),
        ),
      );
      await rm(temp, { recursive: true, force: true });
    } finally {
      if (!passed) await writeArtifacts().catch((error) => console.error(`gate artifacts not written: ${error}`));
    }
  };
  return {
    temp, zetaHome, achillesHome, ownDiscovery, sharedDiscovery, cwd, control, configuredPort, screenshotDir,
    children, logs, secrets, artifactSecrets, frameLog, artifactNotes, readDiscovery, listTokens, redact, safeControl,
    frameRing, gateWait, start, waitFor, waitForExit, startAchilles, cleanup,
    get port() { return port; },
    get origin() { return origin; },
  };
}
