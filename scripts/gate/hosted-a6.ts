import { mkdtemp, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { root, zeta, zetaRef } from "./harness";

const pinned = Bun.spawnSync(["git", "-C", zeta, "rev-parse", "HEAD"]);
const clean = Bun.spawnSync(["git", "-C", zeta, "diff", "--quiet", "HEAD", "--"]);
if (pinned.exitCode || pinned.stdout.toString().trim() !== zetaRef || clean.exitCode)
  throw new Error("hosted a6 requires a clean pinned zeta checkout");
const restarts = process.env.HOSTED_SOAK_RESTARTS;
if (restarts !== "3") throw new Error("hosted a6 requires HOSTED_SOAK_RESTARTS=3");
const dockerHost = process.env.HOSTED_GATE_DOCKER_HOST ?? "unix:///var/run/docker.sock";
if (!/^unix:\/\/\/[^\s]+$/.test(dockerHost)) throw new Error("hosted a6 needs an explicit local Docker socket");
const temp = await mkdtemp("/tmp/ha6-");
try {
  const argv = ["uv", "run", "--with", zeta, "--with", "pytest>=8", "python", "scripts/gate/hosted_a6.py"];
  const child = Bun.spawn(argv, {
    cwd: root,
    env: {
      PATH: process.env.PATH,
      HOME: temp,
      XDG_DATA_HOME: join(temp, "xdg"),
      ZETA_HOME: join(temp, "zeta"),
      ZETA_ACCOUNT_HOME: join(temp, "accounts"),
      ACHILLES_HOME: join(temp, "achilles"),
      PYTHONPATH: `${zeta}:${join(zeta, "src")}`,
      PYTHONDONTWRITEBYTECODE: "1",
      HOSTED_GATE_DOCKER_HOST: dockerHost,
      HOSTED_SOAK_RESTARTS: restarts,
      HOSTED_ZETA_CHECKOUT: zeta,
      PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH ?? join(homedir(), process.platform === "darwin" ? "Library/Caches/ms-playwright" : ".cache/ms-playwright"),
    },
    stdout: "inherit", stderr: "inherit",
  });
  if (await child.exited !== 0) throw new Error("hosted a6 gate failed");
} finally {
  await rm(temp, { recursive: true, force: true });
}
