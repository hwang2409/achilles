import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const root = resolve(new URL("..", import.meta.url).pathname);
const fulcrum = process.env.FULCRUM_DIR;
if (!fulcrum) throw new Error("FULCRUM_DIR is required");
const pin = (await readFile(resolve(root, "fulcrum.rev"), "utf8")).trim();
const vendor = resolve(root, "vendor/fulcrum");
const packages = ["core", "react", "virtual", "markdown", "highlight", "zeta"];

function git(...args: string[]) {
  const result = Bun.spawnSync(["git", "-C", fulcrum, ...args]);
  if (result.exitCode !== 0) throw new Error(result.stderr.toString().trim() || `git ${args.join(" ")} failed`);
  return result.stdout.toString().trim();
}

if (git("rev-parse", "HEAD") !== pin) throw new Error(`FULCRUM_DIR must be at ${pin}`);
if (git("status", "--porcelain")) throw new Error("FULCRUM_DIR must be clean");
const run = (args: string[], cwd: string) => {
  const result = Bun.spawnSync(args, { cwd, stdout: "inherit", stderr: "inherit" });
  if (result.exitCode !== 0) throw new Error(`${args.join(" ")} failed`);
};

async function buildVendor() {
  run(["bun", "run", "build:packages"], fulcrum);
  await rm(vendor, { recursive: true, force: true });
  await mkdir(vendor, { recursive: true });
  for (const name of packages) {
    const dir = resolve(fulcrum, "packages", name);
    // Bun fixes archive timestamps but copies file modes into tar headers.
    run(["find", ".", "-name", "node_modules", "-prune", "-o", "(", "-type", "f", "-o", "-type", "d", ")", "-exec", "chmod", "u=rwX,go=rX", "{}", "+"], dir);
    run(["bun", "pm", "pack", "--filename", resolve(vendor, `fulcrum-${name}.tgz`)], dir);
  }
}

async function archiveDigest() {
  const hasher = new Bun.CryptoHasher("sha256");
  for (const name of packages) hasher.update(await Bun.file(resolve(vendor, `fulcrum-${name}.tgz`)).arrayBuffer());
  // the lock too: a pull that changes the web app's dependencies installs again
  hasher.update(await Bun.file(resolve(root, "apps/web/bun.lock")).arrayBuffer());
  return hasher.digest("hex");
}

/** Names each vendor archive whose sha512 is not the one apps/web/bun.lock pins. */
async function lockMismatches() {
  const lock = await readFile(resolve(root, "apps/web/bun.lock"), "utf8");
  const mismatches = [];
  for (const name of packages) {
    const file = `fulcrum-${name}.tgz`;
    const pinned = lock.match(new RegExp(`"@fulcrum/${name}@[^"]*${file}",.*"(sha512-[^"]+)"\\]`))?.[1];
    const actual = `sha512-${new Bun.CryptoHasher("sha512").update(await Bun.file(resolve(vendor, file)).arrayBuffer()).digest("base64")}`;
    if (pinned !== actual) mismatches.push(`${file}: lock ${pinned ?? "<none>"}, packed ${actual}`);
  }
  return mismatches;
}

export async function prepareWebDependencies(force = false) {
  const app = resolve(root, "apps/web");
  const digest = await archiveDigest();
  const marker = resolve(app, "node_modules/@fulcrum/.achilles-digest");
  if (!force && await Bun.file(marker).text().then(value => value.trim() === digest, () => false)) return;

  const install = Bun.spawnSync(["bun", "install", "--frozen-lockfile", "--no-progress"], { cwd: app, stdout: "inherit", stderr: "inherit" });
  if (install.exitCode !== 0) {
    const mismatches = await lockMismatches();
    if (mismatches.length) throw new Error(`vendor/fulcrum archives do not match apps/web/bun.lock (pack them with bun 1.3.13, this is bun ${Bun.version}; after a fulcrum.rev bump, refresh the lock hashes):\n${mismatches.join("\n")}`);
    throw new Error("bun install --frozen-lockfile failed");
  }
  // bun reuses its cache for file: archives without checking the lock hash, so extract the vendor bytes over the install
  for (const name of packages) {
    const target = resolve(app, "node_modules/@fulcrum", name);
    await rm(target, { recursive: true, force: true });
    await mkdir(target, { recursive: true });
    run(["tar", "-xzf", resolve(vendor, `fulcrum-${name}.tgz`), "--strip-components=1", "-C", target], app);
  }
  await writeFile(marker, `${digest}\n`);
}

const tarballsExist = () => Promise.all(packages.map(name => Bun.file(resolve(vendor, `fulcrum-${name}.tgz`)).exists())).then(results => results.every(Boolean));
if (process.argv.includes("--build-vendor")) {
  await buildVendor();
} else if (process.argv.includes("--install-web")) {
  if (!(await tarballsExist())) await buildVendor();
  await prepareWebDependencies(true);
} else if (process.argv.includes("--prepare-web")) {
  if (!(await tarballsExist())) await buildVendor();
  await prepareWebDependencies();
} else {
  await buildVendor();
  await prepareWebDependencies(true);
}
