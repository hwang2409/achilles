import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dockerEnv, ensureDockerImage } from "./dockerEnv";

test("dockerEnv picks an explicit endpoint, never the current context", async () => {
  const withSocket = await mkdtemp(join(tmpdir(), "docker-env-"));
  const without = await mkdtemp(join(tmpdir(), "docker-env-"));
  try {
    await mkdir(join(withSocket, ".colima/default"), { recursive: true });
    await writeFile(join(withSocket, ".colima/default/docker.sock"), "");
    const colima = `unix://${withSocket}/.colima/default/docker.sock`;
    const rows: [string, Record<string, string>, Record<string, string>][] = [
      ["ACHILLES_DOCKER_HOST wins", { HOME: withSocket, ACHILLES_DOCKER_HOST: "unix:///a.sock", DOCKER_HOST: "unix:///b.sock", DOCKER_CONTEXT: "colima-proto" }, { HOME: withSocket, ACHILLES_DOCKER_HOST: "unix:///a.sock", DOCKER_HOST: "unix:///a.sock" }],
      ["DOCKER_HOST kept", { HOME: withSocket, DOCKER_HOST: "unix:///b.sock", DOCKER_CONTEXT: "colima-proto" }, { HOME: withSocket, DOCKER_HOST: "unix:///b.sock" }],
      ["colima default socket", { HOME: withSocket, DOCKER_CONTEXT: "colima-proto" }, { HOME: withSocket, DOCKER_HOST: colima }],
      ["no host override or colima socket", { HOME: without, DOCKER_CONTEXT: "colima-proto" }, { HOME: without, DOCKER_HOST: "unix:///var/run/docker.sock" }],
      ["no context override or colima socket", { HOME: without }, { HOME: without, DOCKER_HOST: "unix:///var/run/docker.sock" }],
    ];
    for (const [name, env, expected] of rows) expect(dockerEnv(env), name).toEqual(expected);
  } finally {
    await rm(withSocket, { recursive: true, force: true });
    await rm(without, { recursive: true, force: true });
  }
});

test("ensureDockerImage runs docker on the explicit endpoint and names it on failure", async () => {
  const calls: { args: string[]; env: Record<string, string | undefined> }[] = [];
  const spawn = (args: string[], options: { env: Record<string, string | undefined> }) => { calls.push({ args, env: options.env }); return { exited: Promise.resolve(1) }; };
  const env = { HOME: "/nonexistent", ACHILLES_DOCKER_HOST: "unix:///chosen.sock", DOCKER_CONTEXT: "colima-proto" };
  await expect(ensureDockerImage("node:test", env, spawn)).rejects.toThrow("docker pull node:test failed on unix:///chosen.sock");
  expect(calls.map((call) => call.args)).toEqual([["docker", "image", "inspect", "node:test"], ["docker", "pull", "--quiet", "node:test"]]);
  for (const call of calls) expect([call.env.DOCKER_HOST, call.env.DOCKER_CONTEXT]).toEqual(["unix:///chosen.sock", undefined]);
});
