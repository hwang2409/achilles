import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

const limit = 4096;
const allow = ["read", "websearch", "inbox(list)", "inbox(sent)", "inbox(projects)", "relay(addresses)", "relay(status)", "task_output"];
const ask = ["bash", "run_background", "write", "edit", "fetch", "relay(join)", "relay(leave)", "relay(send)",
  "inbox(send)", "inbox(claim)", "inbox(done)", "task_input", "task_kill", "session_push", "request_attention", "resolve_attention"];
const prefixes = ["launchctl *", "/bin/launchctl *", "tailscale serve*", "tailscale funnel*", "caddy *", "gh pr merge*",
  "git push * main*", "git push * HEAD:main*", "git push * refs/heads/main*", "achilles hosted install*", "achilles hosted deploy*",
  "uv run achilles hosted install*", "uv run achilles hosted deploy*"];
const deny = ["bash", "run_background"].flatMap(tool => prefixes.map(prefix => `${tool}(${prefix})`));
const expected = { enforce_approvals: true, approval: { allow, ask, deny } };

async function readConfig(path: string, uid: number, installed = false) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const meta = await file.stat();
    const mode = meta.mode & 0o7777;
    if (!meta.isFile() || meta.uid !== uid || meta.nlink !== 1 || meta.size > limit ||
        (installed ? mode !== 0o600 : (mode & ~0o644) !== 0)) throw new Error();
    const bytes = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (!length || length > limit) throw new Error();
    return bytes.subarray(0, length);
  } finally { await file.close(); }
}

export async function installHostedConfig(release: string, home: string, uid: number, origin: string) {
  const bytes = await readConfig(join(release, "config/hosted-settings.toml"), uid);
  // Exact equality is also the closed rule grammar: no unlisted rule can reach Zeta's parser.
  if (!isDeepStrictEqual(Bun.TOML.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)), expected)) throw new Error();
  await mkdir(home, { mode: 0o700, recursive: true });
  const meta = await lstat(home);
  if (!meta.isDirectory() || meta.uid !== uid || (meta.mode & 0o7777) !== 0o700) throw new Error();
  await installOwned(home, "settings.toml", uid, bytes);
  // Use Serve to supply identity; never store a login header or bypass the identity gate.
  const mcp = { servers: { achilles: { transport: "streamable-http", url: `${origin}/mcp/` } } };
  await installOwned(home, "mcp.json", uid, Buffer.from(JSON.stringify(mcp, null, 2) + "\n"));
}

async function installOwned(home: string, name: string, uid: number, bytes: Buffer) {
  const target = join(home, name);
  const previous = await readConfig(target, uid, true).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (previous) {
    if (!previous.equals(bytes)) throw new Error();
    return;
  }
  const temporary = join(home, `.config-${randomBytes(8).toString("hex")}`);
  const file = await open(temporary, "wx", 0o600);
  try {
    try { await file.writeFile(bytes); await file.sync(); } finally { await file.close(); }
    // The supervisor owns the exclusive hosted run directory before installing.
    await rename(temporary, target);
    const dir = await open(home, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { await dir.sync(); } finally { await dir.close(); }
    if (!(await readConfig(target, uid, true)).equals(bytes)) throw new Error();
  } finally { await unlink(temporary).catch(() => {}); }
}
