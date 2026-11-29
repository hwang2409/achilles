import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = new URL("./eval-watchdog.sh", import.meta.url).pathname;
async function watch(silent: number, command: string[], env?: Record<string, string>) {
  const child = Bun.spawn([script, String(silent), ...command], { stdout: "pipe", stderr: "pipe", env: env && { ...process.env, ...env } });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, output: stdout + stderr };
}
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test("a silent bun is dumped, killed with its process group, and fails the step", async () => {
  const started = performance.now();
  // bun stays alive but prints nothing more, as the stalled eval did; its child sleep shares the group
  const { code, output } = await watch(2, ["bun", "-e", "const child = Bun.spawn(['sleep', '60']); console.log('started', child.pid); setInterval(() => {}, 1000);"]);
  expect(code, output).toBe(124);
  expect(performance.now() - started, "the watchdog must fire soon after the silence").toBeLessThan(15_000);
  const sleeper = Number(output.match(/started (\d+)/)?.[1]);
  expect(output).toContain("eval watchdog: no output for 2s from: bun -e");
  expect(output).toMatch(/eval watchdog: bun \d+ threads/);
  expect(output).toMatch(/eval watchdog: bun \d+ fds/);
  if (existsSync("/proc/self/task")) { expect(output).toMatch(/\/proc\/\d+\/task\/\d+ bun /); expect(output).toMatch(/socket:|pipe:|\/dev\/null/); }
  expect(output).toContain("eval watchdog: process table");
  expect(output).toContain(`sleep 60`);
  expect(output).toMatch(/eval watchdog: killed process group \d+/);
  expect(alive(sleeper), "the stalled process group must be killed").toBe(false);
}, 30_000);

test("a command that finishes keeps its exit code and output", async () => {
  expect(await watch(2, ["sh", "-c", "echo out; echo err >&2; exit 3"])).toEqual({ code: 3, output: "out\nerr\n" });
}, 30_000);

test("a slow command that keeps printing is not killed", async () => {
  // 1 s ticks against a 4 s limit: a loaded runner can stretch one tick past 2 s, so the limit keeps that margin
  const { code, output } = await watch(4, ["sh", "-c", "for i in 1 2 3 4 5; do echo tick $i; sleep 1; done"]);
  expect(code, output).toBe(0);
  expect(output).toBe("tick 1\ntick 2\ntick 3\ntick 4\ntick 5\n");
}, 30_000);

test("gaps under the silence limit never fire it, and one gap over it does", async () => {
  // scaled: setup stages print a progress line before each child, so no legitimate gap exceeds one child's bound
  const steady = await watch(5, ["sh", "-c", "for i in 1 2 3 4; do echo stage $i; sleep 1.5; done"]);
  expect(steady.code, steady.output).toBe(0);
  expect(steady.output).toBe("stage 1\nstage 2\nstage 3\nstage 4\n");
  const stalled = await watch(3, ["sh", "-c", "echo stage 1; sleep 1.5; echo stage 2; sleep 20; echo stage 3"]);
  expect(stalled.code, stalled.output).toBe(124);
  expect(stalled.output).toStartWith("stage 1\nstage 2\n");
  expect(stalled.output, "the step must be killed before its next stage").not.toMatch(/^stage 3$/m);
}, 30_000);

test("silence is wall time, so a slow poll loop fires after the limit, not after that many polls", async () => {
  // a sleep on PATH that takes 4 s and counts its calls slows only the watchdog's poll; the command uses /bin/sleep
  const dir = mkdtempSync(join(tmpdir(), "eval-watchdog-"));
  try {
    const polls = join(dir, "polls");
    writeFileSync(join(dir, "sleep"), `#!/bin/sh\necho poll >> "${polls}"\nexec /bin/sleep 4\n`);
    chmodSync(join(dir, "sleep"), 0o755);
    const { code, output } = await watch(2, ["sh", "-c", "echo started; exec /bin/sleep 60"], { PATH: `${dir}:${process.env.PATH}` });
    expect(code, output).toBe(124);
    expect(output).toStartWith("started\neval watchdog: no output for 2s from: sh -c");
    // poll 1 sees "started"; poll 2 is 4 s of silence, over the 2 s limit. a poll count would wait for poll 3
    expect(readFileSync(polls, "utf8").split("\n").filter(Boolean).length, "the watchdog must fire on the first poll past the limit").toBe(2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
