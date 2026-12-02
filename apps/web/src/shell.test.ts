import { expect, test } from "bun:test";

test("bootstrap removes the injected shell token and reads it only once", async () => {
  const token = "fixture-shell-token";
  const meta = document.createElement("meta");
  meta.name = "achilles-shell";
  meta.content = token;
  document.head.append(meta);
  try {
    // A fresh module instance: other suites already imported the browser runtime.
    const bootstrap = "./shell.ts?bootstrap-test";
    const { shellHeaders }: typeof import("./shell") = await import(bootstrap);
    expect(document.documentElement.outerHTML).not.toContain(token);
    expect(shellHeaders()).toEqual({ "X-Achilles-Shell": token });
    meta.content = "not-the-startup-token";
    document.head.append(meta);
    expect(shellHeaders()).toEqual({ "X-Achilles-Shell": token });
  } finally {
    meta.remove();
  }
});

/** A fresh shell module that loaded `startup`, over a server whose current token is `server.token`. */
async function restartedShell(name: string, server: { token: string; refuse?: string }) {
  const meta = document.createElement("meta");
  meta.name = "achilles-shell";
  meta.content = "startup-token";
  document.head.append(meta);
  const shell: typeof import("./shell") = await import(`./shell.ts?${name}`);
  const calls: { url: string; token: string | null; init?: RequestInit }[] = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, token: new Headers(init?.headers).get("X-Achilles-Shell"), init });
    if (url === "/") return new Response(`<html><head><meta name="achilles-shell" content="${server.token}"></head><body></body></html>`);
    if (server.refuse) return new Response(server.refuse, { status: 403 });
    return new Headers(init?.headers).get("X-Achilles-Shell") === server.token ? Response.json({ ok: true }) : new Response("shell request required", { status: 403 });
  }) as typeof fetch;
  return { shell, calls, fetcher };
}

test("a shell refusal reads the new token from the app shell once and retries once", async () => {
  const { shell, calls, fetcher } = await restartedShell("restart-ok", { token: "restarted-token" });
  const [a, b] = await Promise.all([shell.shellFetch("/api/a", {}, fetcher), shell.shellFetch("/api/b", {}, fetcher)]);
  expect([a.status, b.status]).toEqual([200, 200]);
  // both refused requests share one read of the shell
  expect(calls.filter(({ url }) => url === "/")).toHaveLength(1);
  expect(calls.find(({ url }) => url === "/")?.init).toMatchObject({ credentials: "same-origin", cache: "no-store" });
  expect(calls.filter(({ url }) => url !== "/").map(({ url, token }) => `${url} ${token}`).sort())
    .toEqual(["/api/a restarted-token", "/api/a startup-token", "/api/b restarted-token", "/api/b startup-token"]);
  expect(shell.shellRefusal.getSnapshot()).toBe(null);
});

test("a refused new token shows the restart notice and sends nothing more", async () => {
  const { shell, calls, fetcher } = await restartedShell("restart-refused", { token: "restarted-token", refuse: "shell request required" });
  let told = 0;
  shell.shellRefusal.subscribe(() => { told++; });
  const response = await shell.shellFetch("/api/a", { method: "POST", body: "{}" }, fetcher);
  expect(response.status).toBe(403);
  expect(calls.map(({ url, token }) => `${url} ${token}`)).toEqual(["/api/a startup-token", "/ null", "/api/a restarted-token"]);
  expect([shell.shellRefusal.getSnapshot(), told]).toEqual(["restarted", 1]);
});

test("another 403 is returned as is, without a retry", async () => {
  const { shell, calls, fetcher } = await restartedShell("restart-other", { token: "startup-token", refuse: "origin is not allowed" });
  expect((await shell.shellFetch("/api/a", {}, fetcher)).status).toBe(403);
  expect(calls.map(({ url }) => url)).toEqual(["/api/a"]);
  expect(shell.shellRefusal.getSnapshot()).toBe(null);
});

test("a not-same-origin refusal shows the neutral notice, without a token read or a retry", async () => {
  const { shell, calls, fetcher } = await restartedShell("refused-origin", { token: "restarted-token", refuse: "same-origin request required" });
  expect((await shell.shellFetch("/api/a", {}, fetcher)).status).toBe(403);
  expect(calls.map(({ url }) => url)).toEqual(["/api/a"]);
  expect(shell.shellRefusal.getSnapshot()).toBe("refused");
});
