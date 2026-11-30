import { realpath } from "node:fs/promises";

export const PAGES_PROJECT = "achilles pages"; // PAGES_PROJECT_NAME in apps/web/src/zeta/project.ts

/** A process's working directory: `lsof` on macOS, /proc on linux. */
export async function processCwd(pid: number): Promise<string> {
  if (process.platform === "linux") return await realpath(`/proc/${pid}/cwd`);
  const out = Bun.spawnSync(["lsof", "-a", "-d", "cwd", "-p", String(pid), "-Fn"], { stdout: "pipe", stderr: "ignore" }).stdout.toString();
  const line = out.split("\n").find((row) => row.startsWith("n"));
  if (!line) throw new Error(`no cwd for pid ${pid}`);
  return await realpath(line.slice(1));
}

async function rpc(url: string, token: string, calls: [string, Record<string, unknown>][]): Promise<unknown[]> {
  const socket = new WebSocket(url, ["zeta.v1", `zeta.bearer.${token}`]);
  try {
    await new Promise<void>((ok, fail) => { socket.onopen = () => ok(); socket.onerror = () => fail(new Error(`zeta websocket ${url} failed`)); });
    const results: unknown[] = [];
    for (const [index, [method, params]] of calls.entries()) {
      results.push(await new Promise((ok, fail) => {
        const timer = setTimeout(() => fail(new Error(`zeta ${method} timed out`)), 15_000);
        socket.onmessage = (message) => {
          const value = JSON.parse(String(message.data));
          if (value.id !== index + 1) return;
          clearTimeout(timer);
          value.error ? fail(new Error(`zeta ${method}: ${JSON.stringify(value.error)}`)) : ok(value.result);
        };
        socket.send(JSON.stringify({ jsonrpc: "2.0", id: index + 1, method, params }));
      }));
    }
    return results;
  } finally { socket.close(); }
}

/**
 * Zeta reads chats by id only in serve's launch project, which zeta takes from serve's cwd at start (with zeta #1671,
 * only a project whose root is exactly that cwd). Fails, naming both paths, unless serve's process cwd is exactly the
 * root of the registered "achilles pages" project.
 */
export async function assertServeAtPagesRoot(discovery: { pid: number; port: number; controller_token: string }): Promise<string> {
  const [, listed] = await rpc(`ws://127.0.0.1:${discovery.port}`, discovery.controller_token, [
    ["hello", { protocol_version: "1.1", client_version: "1.1", features: ["multi_controller", "state_read_v1"], role: "controller" }],
    ["state_projects", { limit: 200 }],
  ]) as [unknown, { items?: { name?: unknown; path?: unknown }[] }];
  const project = (listed.items ?? []).find((row) => row.name === PAGES_PROJECT);
  const cwd = await processCwd(discovery.pid);
  const root = typeof project?.path === "string" ? await realpath(project.path).catch(() => project.path as string) : null;
  if (root !== cwd) throw new Error(`zeta serve (pid ${discovery.pid}) cwd ${cwd} is not the registered "${PAGES_PROJECT}" root ${root ?? "(no such project)"}`);
  return cwd;
}
