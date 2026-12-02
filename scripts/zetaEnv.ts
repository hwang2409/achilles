import { homedir } from "node:os";
import { resolve } from "node:path";

/** Where a spawned zeta may keep its state: a gate's temp root, an isolated hosted root, or the homes `make dev` names on purpose. */
export type ZetaHomes = { tempRoot: string } | { hostedRoot: string } | { realHome: true };

/**
 * The one way scripts/ hands an env to a spawned `zeta` (or `uv run ... zeta`): zeta's own default home is the real
 * ~/.zeta, so ZETA_HOME must be explicit. Under a temp root, ZETA_HOME (and ACHILLES_HOME when set) must sit below it
 * and never be the real homes. `{ realHome: true }` is make dev only. scripts/zetaEnv.test.ts fails CI on a zeta spawn
 * that does not pass its env through here.
 */
export function zetaEnv(env: NodeJS.ProcessEnv, homes: ZetaHomes): NodeJS.ProcessEnv {
  const fix = "pass the temp-home env through zetaEnv(env, { tempRoot })";
  if (!env.ZETA_HOME) throw new Error(`zeta spawn refused: ZETA_HOME is unset, so zeta would use the real ~/.zeta; ${fix}`);
  if ("realHome" in homes) return env;
  const base = "tempRoot" in homes ? homes.tempRoot : homes.hostedRoot;
  const root = `${resolve(base)}/`;
  const real = [resolve(homedir(), ".zeta"), resolve(homedir(), ".local/share/achilles")];
  for (const name of ["ZETA_HOME", "ACHILLES_HOME"] as const) {
    const value = env[name];
    if (value === undefined) continue;
    const path = resolve(value);
    if (real.includes(path) || !`${path}/`.startsWith(root)) throw new Error(`zeta spawn refused: ${name}=${value} is not a temp home under ${base}; ${fix}`);
  }
  return env;
}
