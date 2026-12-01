import { expect, test } from "bun:test";
import { chmod, copyFile, mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";

test("fulcrum archives have the same hash across checkout modes and mtimes", async () => {
  const cache = join(import.meta.dir, "../.cache");
  await mkdir(cache, { recursive: true });
  const root = await mkdtemp(join(cache, "fulcrum-test-"));
  const checkout = join(root, "fulcrum");
  const packages = ["core", "react", "virtual", "markdown", "highlight", "zeta"];
  const run = (cwd: string, ...command: string[]) => {
    const { exitCode, stdout, stderr } = Bun.spawnSync(command, { cwd, env: { ...process.env, FULCRUM_DIR: checkout } });
    if (exitCode !== 0) throw new Error(`${command.join(" ")} failed: ${stdout}\n${stderr}`);
    return stdout.toString().trim();
  };
  try {
    await mkdir(join(root, "scripts"));
    await copyFile(join(import.meta.dir, "fulcrum.ts"), join(root, "scripts/fulcrum.ts"));
    await mkdir(checkout);
    await writeFile(join(checkout, "package.json"), JSON.stringify({ scripts: { "build:packages": "true" } }));
    for (const name of packages) {
      const dir = join(checkout, "packages", name);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "package.json"), JSON.stringify({ name: `@fulcrum/${name}`, version: "0.0.0" }));
      await writeFile(join(dir, "index.js"), "export {};\n");
    }
    run(checkout, "git", "init", "-q");
    run(checkout, "git", "add", ".");
    run(checkout, "git", "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "fixture");
    await writeFile(join(root, "fulcrum.rev"), run(checkout, "git", "rev-parse", "HEAD"));

    const pack = async (mask: string, dirMode: number, fileMode: number, time: number) => {
      for (const name of packages) {
        const dir = join(checkout, "packages", name);
        await chmod(dir, dirMode);
        for (const file of ["package.json", "index.js"]) {
          await chmod(join(dir, file), fileMode);
          await utimes(join(dir, file), time, time);
        }
      }
      run(root, "sh", "-c", 'umask "$1"; exec "$2" scripts/fulcrum.ts --build-vendor', "sh", mask, process.execPath);
      return Promise.all(packages.map(async name => {
        const archive = await Bun.file(join(root, "vendor/fulcrum", `fulcrum-${name}.tgz`)).arrayBuffer();
        return new Bun.CryptoHasher("sha512").update(archive).digest("hex");
      }));
    };

    const standard = await pack("022", 0o755, 0o644, 1_000_000_000);
    expect(await pack("002", 0o775, 0o664, 1_500_000_000)).toEqual(standard);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
