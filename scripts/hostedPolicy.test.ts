import { expect, test } from "bun:test";
import { chmod, link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { installHostedConfig } from "./hostedPolicy";

const canonical = await readFile(join(import.meta.dir, "../config/hosted-settings.toml"), "utf8");

test.each<[string, (path: string) => Promise<unknown>]>([
  ["missing", async () => {}],
  ["directory", path => mkdir(path)],
  ["symlink", path => symlink(join(import.meta.dir, "../config/hosted-settings.toml"), path)],
  ["hard link", async path => { await writeFile(`${path}.other`, canonical); await link(`${path}.other`, path); }],
  ["too large", path => writeFile(path, canonical + " ".repeat(4096))],
  ["malformed", path => writeFile(path, canonical + "\n[")],
  ["duplicate tier", path => writeFile(path, canonical + "\nallow = []\n")],
  ["unknown tier", path => writeFile(path, canonical + "\nextra = []\n")],
  ["disabled enforcement", path => writeFile(path, canonical.replace("enforce_approvals = true", "enforce_approvals = false"))],
  ["missing enforcement", path => writeFile(path, canonical.replace("enforce_approvals = true\n", ""))],
  ["mistyped enforcement", path => writeFile(path, canonical.replace("enforce_approvals = true", "enforce_approvals = 1"))],
  ["missing tier", path => writeFile(path, canonical.slice(0, canonical.indexOf("deny =")))],
  ["changed rule", path => writeFile(path, canonical.replace('"read"', '"fetch"'))],
  ["broad glob", path => writeFile(path, canonical.replace('"read"', '"read(*)"'))],
  ["unsafe mode", async path => { await writeFile(path, canonical); await chmod(path, 0o666); }],
])("refuses %s policy before creating the hosted home", async (_label, arrange) => {
  const root = await mkdtemp("/tmp/ach-policy-");
  const path = join(root, "config/hosted-settings.toml");
  const home = join(root, "zeta");
  try {
    await mkdir(join(root, "config"));
    await arrange(path);
    await expect(installHostedConfig(root, home, process.getuid!(), "https://hosted.example.test")).rejects.toThrow();
    await expect(readFile(join(home, "settings.toml"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally { await rm(root, { recursive: true, force: true }); }
});
