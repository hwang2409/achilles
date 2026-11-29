import { existsSync } from "node:fs";

type Env = Record<string, string | undefined>;

// the docker daemon achilles scripts use: never the current docker context, which may point at another colima profile
export function dockerEndpoint(env: Env): string | undefined {
  if (env.ACHILLES_DOCKER_HOST) return env.ACHILLES_DOCKER_HOST;
  if (env.DOCKER_HOST) return env.DOCKER_HOST;
  const socket = `${env.HOME}/.colima/default/docker.sock`;
  return env.HOME && existsSync(socket) ? `unix://${socket}` : undefined;
}

// env for a child that runs docker; DOCKER_CONTEXT is dropped so only DOCKER_HOST decides the daemon
export function dockerEnv<T extends Env>(env: T): T {
  const host = dockerEndpoint(env);
  if (!host) return env;
  const { DOCKER_CONTEXT: _, ...rest } = env;
  return { ...rest, DOCKER_HOST: host } as T;
}

type Spawn = (args: string[], options: { env: Env; stdout: "ignore"; stderr: "ignore" | "inherit" }) => { exited: Promise<number> };

export async function ensureDockerImage(image: string, env: Env, spawn: Spawn = Bun.spawn) {
  const child = dockerEnv(env);
  if ((await spawn(["docker", "image", "inspect", image], { env: child, stdout: "ignore", stderr: "ignore" }).exited) === 0) return;
  if ((await spawn(["docker", "pull", "--quiet", image], { env: child, stdout: "ignore", stderr: "inherit" }).exited) === 0) return;
  throw new Error(`docker pull ${image} failed on ${child.DOCKER_HOST ?? "the default docker endpoint"}: page builds need docker (set ACHILLES_DOCKER_HOST to choose the daemon)`);
}
