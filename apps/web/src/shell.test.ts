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
