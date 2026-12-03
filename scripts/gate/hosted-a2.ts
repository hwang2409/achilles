import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { root, zeta, zetaRef } from "./harness";

const pinned = Bun.spawnSync(["git", "-C", zeta, "rev-parse", "HEAD"]);
const clean = Bun.spawnSync(["git", "-C", zeta, "diff", "--quiet", "HEAD", "--"]);
if (pinned.exitCode || pinned.stdout.toString().trim() !== zetaRef || clean.exitCode)
  throw new Error("hosted a2 requires a clean pinned zeta checkout");
const temp = await mkdtemp(join(tmpdir(), "ach-a2-"));
try {
  const argv = ["uv", "run", "--with", zeta, "--with", "pytest>=8", "python", "scripts/gate/hosted-a2.py"];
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
      HOSTED_A2_ZETA: zeta,
      HOSTED_A3: process.env.HOSTED_A3,
      PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH ?? join(homedir(), process.platform === "darwin" ? "Library/Caches/ms-playwright" : ".cache/ms-playwright"),
    },
    stdout: "inherit", stderr: "inherit",
  });
  if (await child.exited !== 0) throw new Error("hosted a2 gate failed");
} finally {
  await rm(temp, { recursive: true, force: true });
}
