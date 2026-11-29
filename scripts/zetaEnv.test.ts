import { expect, test } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";

const scripts = resolve(new URL(".", import.meta.url).pathname);
// a spawn call (any spawn/exec helper, or the gates' start/run wrappers), not its definition
const CALL = /(?<!function\s)\b(spawn|spawnSync|execFile|execFileSync|exec|execSync|start|run)\(/g;
// argv that runs the zeta CLI: a "zeta" argument (`uv run ... zeta`, PATH zeta), or a zeta executable variable.
// python helpers on zeta's code (`uv run --project zeta python scripts/*-server.py`) are tests/homes.py's (#362).
// a "zeta" path segment inside join(...) or resolve(...) is a folder name, not the command
const RUNS_ZETA = /(?<!\b(?:join|resolve)\([^()]*)"zeta"|\bexecutable\b|\bzetaExecutable\(|\[zeta,/;

function calls(source: string): { line: number; text: string }[] {
  const found: { line: number; text: string }[] = [];
  for (const match of source.matchAll(CALL)) {
    let depth = 0, end = match.index! + match[0].length - 1;
    for (; end < source.length; end++) {
      const char = source[end];
      if (char === "(") depth++;
      else if (char === ")" && --depth === 0) break;
    }
    found.push({ line: source.slice(0, match.index).split("\n").length, text: source.slice(match.index, end + 1) });
  }
  return found;
}

export function zetaSpawnOffenders(files: { path: string; source: string }[]): string[] {
  return files.flatMap(({ path, source }) => path.endsWith("zetaEnv.ts") ? [] : calls(source)
    .filter(({ text }) => RUNS_ZETA.test(text) && !text.includes("zetaEnv("))
    .map(({ line }) => `${path}:${line}`));
}

test("every zeta spawn in scripts/ passes its env through zetaEnv", async () => {
  const files: { path: string; source: string }[] = [];
  for await (const entry of new Bun.Glob("**/*.ts").scan({ cwd: scripts })) {
    if (entry.includes("node_modules/") || entry.endsWith(".test.ts")) continue;
    files.push({ path: relative(resolve(scripts, ".."), resolve(scripts, entry)), source: await Bun.file(resolve(scripts, entry)).text() });
  }
  const offenders = zetaSpawnOffenders(files);
  expect(offenders, `these calls spawn zeta with an env that may fall back to the real ~/.zeta. fix: pass the env as zetaEnv(env, { tempRoot }) (make dev: zetaEnv(env, { realHome: true })) from scripts/zetaEnv.ts`).toEqual([]);
});

test("the scan flags a direct zeta spawn and accepts one through zetaEnv", () => {
  const direct = `Bun.spawnSync([executable, "project", "init", dir], { env: process.env });\nstart("uv", ["run", "--project", zeta, "zeta", "serve"], env);`;
  expect(zetaSpawnOffenders([{ path: "x.ts", source: direct }])).toEqual(["x.ts:1", "x.ts:2"]);
  const guarded = `Bun.spawnSync([executable, "project"], { env: zetaEnv(env, { tempRoot }) });\nBun.spawnSync(["git", "init", join(root, "zeta-home")]);\nowner.run("git", ["clone", url, join(temp, "zeta")]);`;
  expect(zetaSpawnOffenders([{ path: "x.ts", source: guarded }])).toEqual([]);
});

test("zetaEnv refuses a missing, real, or outside home and returns a temp one", async () => {
  const { zetaEnv } = await import("./zetaEnv");
  const temp = "/tmp/gate-root";
  expect(() => zetaEnv({}, { tempRoot: temp })).toThrow("ZETA_HOME is unset");
  expect(() => zetaEnv({}, { realHome: true })).toThrow("pass the temp-home env");
  expect(() => zetaEnv({ ZETA_HOME: join(homedir(), ".zeta") }, { tempRoot: homedir() })).toThrow("is not a temp home");
  expect(() => zetaEnv({ ZETA_HOME: join(homedir(), ".cache/gate/z"), ACHILLES_HOME: join(homedir(), ".local/share/achilles") }, { tempRoot: homedir() })).toThrow("ACHILLES_HOME=");
  expect(() => zetaEnv({ ZETA_HOME: "/tmp/elsewhere/z" }, { tempRoot: temp })).toThrow("is not a temp home under /tmp/gate-root");
  expect(() => zetaEnv({ ZETA_HOME: "/tmp/gate-root-2/z" }, { tempRoot: temp })).toThrow("is not a temp home");
  const env = { ZETA_HOME: `${temp}/zeta-home`, ACHILLES_HOME: `${temp}/achilles-home` };
  expect(zetaEnv(env, { tempRoot: temp })).toBe(env);
  expect(zetaEnv({ ZETA_HOME: join(homedir(), ".zeta") }, { realHome: true }).ZETA_HOME).toBe(join(homedir(), ".zeta"));
});

test("registerPagesProject with an env without ZETA_HOME throws before it spawns zeta", async () => {
  const temp = await mkdtemp(join(tmpdir(), "achilles-zeta-env-"));
  const saved = process.env.ZETA_HOME;
  try {
    delete process.env.ZETA_HOME;
    const marker = join(temp, "spawned");
    const fake = join(temp, "zeta");
    await writeFile(fake, `#!/bin/sh\ntouch ${JSON.stringify(marker)}\n`);
    await chmod(fake, 0o755);
    const { ZETA_HOME: _, ...withoutHome } = process.env;
    const { registerPagesProject } = await import("./dev");
    expect(() => registerPagesProject(fake, temp, withoutHome, { tempRoot: temp })).toThrow("pass the temp-home env");
    expect(await Bun.file(marker).exists(), "zeta ran with no ZETA_HOME, so it would write the real ~/.zeta").toBe(false);
  } finally {
    if (saved !== undefined) process.env.ZETA_HOME = saved;
    await rm(temp, { recursive: true, force: true });
  }
});
