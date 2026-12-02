export type ProcessIdentity = { pid: number; started: string; command: string; parent?: number; pgid?: number };

export function ownedProcessMatches(saved: ProcessIdentity, current: ProcessIdentity | null): boolean {
  return current !== null && saved.pid === current.pid && saved.started === current.started && saved.command === current.command;
}

// Keep dev's ps queries unchanged; hosted uses an absolute executable and untruncated argv.
export async function processIdentity(pid: number, mode: "dev" | "stop" | "hosted" = "dev"): Promise<ProcessIdentity | null> {
  if (mode !== "stop" && (!Number.isInteger(pid) || pid <= 0)) return null;
  const id = String(pid);
  if (mode === "hosted") {
    const result = Bun.spawnSync(["/bin/ps", "-ww", "-p", id, "-o", "ppid=", "-o", "pgid=", "-o", "lstart=", "-o", "command="], {
      env: { LC_ALL: "C" }, stderr: "ignore",
    });
    const row = /^(\d+)\s+(\d+)\s+(.{24})\s+(.+)$/.exec(result.stdout.toString().trim());
    if (result.exitCode !== 0 || !row) return null;
    return { pid, parent: Number(row[1]), pgid: Number(row[2]), started: row[3], command: row[4] };
  }
  const started = Bun.spawnSync(["ps", "-p", id, "-o", "lstart="]);
  const command = Bun.spawnSync(mode === "stop" ? ["ps", "-p", id, "-o", "command="] : ["ps", "-o", "args=", "-p", id]);
  if (started.exitCode || command.exitCode) return null;
  return { pid, started: started.stdout.toString().trim(), command: command.stdout.toString().trim() };
}
