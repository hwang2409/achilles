import "../test-dom";
import { afterEach, expect, test } from "bun:test";
import type { ZetaClient } from "@fulcrum/zeta";

const { cleanup, fireEvent, render, screen, waitFor } = await import("@testing-library/react");
const { Model } = await import("./Settings");

afterEach(cleanup);

// synthetic zeta answers only; `mcp` is the effective MCP list
function mount(summary: Record<string, unknown>, { mcp = [] as unknown[] } = {}) {
  const client = { features: ["state_read_v1", "mcp_management_v1"], request: async (method: string) => method === "state_settings"
    ? { model: null, provider: null, approval_mode: null, max_depth: 3, ...summary }
    : { revision: "a".repeat(64), data: { items: mcp } } } as unknown as ZetaClient;
  const connection = { client, state: { phase: "connected", authority: "controller" } as const, subscribe: () => () => {} };
  return render(<Model connection={connection} />);
}
// the text a person sees: everything outside a closed Details toggle
const visibleText = () => {
  const copy = document.body.cloneNode(true) as Element;
  copy.querySelectorAll("details").forEach((details) => details.remove());
  return copy.textContent ?? "";
};

test.each([
  ["zeta reports the default it uses", { effective: { model: "fixture-model" } }, "Default (fixture-model)"],
  ["zeta reports no default", {}, "Zeta's default"],
  ["settings.toml names a model", { model: "named-model", effective: { model: "fixture-model" } }, "named-model"],
] as const)("the default model in plain words when %s: no file names or keys outside Details", async (_name, summary, model) => {
  mount(summary);
  await waitFor(() => expect(visibleText()).toContain(model));
  expect(visibleText().match(/settings\.toml|max_depth|nesting depth/gi)).toBeNull();
  expect(document.querySelector("details")?.textContent).toContain("Agents can start helpers up to 3 levels down.");
});

const home = (saved: unknown, effective: unknown, hash = "a") => ({
  revision: `sha256:${hash.repeat(64)}`, settings_malformed: false,
  settings: { approval: { default: saved, effective_default: effective } },
});
const mountApproval = (request: (method: string, params: unknown) => Promise<unknown>, authority: "controller" | "observer" = "controller") => {
  const client = { features: ["home_settings_v1"], request } as unknown as ZetaClient;
  render(<Model connection={{ client, state: { phase: "connected", authority }, subscribe: () => () => {} }} />);
  return screen.findByRole<HTMLSelectElement>("combobox", { name: "Saved default tool access" });
};

test("a confirmed CAS save changes the preference, not the overridden effective mode", async () => {
  const select = await mountApproval(async (method, params) => {
    if (method === "home_settings_get") return home("ask", "ask");
    expect(method).toBe("home_settings_update");
    expect(params).toEqual({ expected_revision: home("ask", "ask").revision, changes: [{ key: "approval.default", value: "allow" }] });
    return home("allow", "ask", "b");
  });
  expect(select.value).toBe("ask");
  fireEvent.change(select, { target: { value: "allow" } });
  await screen.findByText("Saved preference: Yolo.", { exact: false });
  expect(select.value).toBe("allow");
  expect(visibleText()).toContain("New chats use Ask first now.");
  expect(visibleText()).toContain("also applies to other Zeta sessions that use the same home");
});

test("a stale revision refreshes the preference without retrying the write", async () => {
  let reads = 0, writes = 0;
  const select = await mountApproval(async (method) => {
    if (method === "home_settings_get") return reads++ === 0 ? home("ask", "ask") : home("allow", "allow", "b");
    writes++;
    throw { data: { code: "stale_revision" } };
  });
  fireEvent.change(select, { target: { value: "allow" } });
  expect((await screen.findByRole("alert")).textContent).toContain("changed elsewhere");
  expect([select.value, reads, writes]).toEqual(["allow", 2, 1]);
});

test("a rejected write keeps the confirmed preference", async () => {
  const select = await mountApproval(async (method) => {
    if (method === "home_settings_get") return home("ask", "ask");
    throw new Error("synthetic refusal");
  });
  fireEvent.change(select, { target: { value: "allow" } });
  expect((await screen.findByRole("alert")).textContent).toContain("Could not save");
  expect(select.value).toBe("ask");
  expect(select.disabled).toBe(false);
});

test("an observer can read the default but cannot write it", async () => {
  const select = await mountApproval(async () => home("allow", "allow"), "observer");
  expect([select.value, select.disabled]).toEqual(["allow", true]);
});

test("invalid outside input never produces a writable approval setting", async () => {
  const client = { features: ["home_settings_v1"], request: async () => home("allow", "invented") } as unknown as ZetaClient;
  render(<Model connection={{ client, state: { phase: "connected", authority: "controller" }, subscribe: () => () => {} }} />);
  expect((await screen.findByRole("alert")).textContent).toContain("Could not read the default");
  expect(screen.queryByRole("combobox")).toBeNull();
});

test("MCP trust guidance shows only when a project server waits for trust", async () => {
  mount({}, { mcp: [{ name: "fixture-tools", status: "pending trust" }, { name: "ready-tools", status: "configured" }] });
  await screen.findByRole("heading", { name: "Tools waiting for trust" });
  expect(screen.getByRole("note").textContent).toContain("fixture-tools");
  expect(screen.getByRole("note").textContent).not.toContain("ready-tools");
  cleanup();
  mount({}, { mcp: [{ name: "ready-tools", status: "configured" }] });
  await screen.findAllByText("Zeta's default");
  expect(screen.queryByRole("heading", { name: "Tools waiting for trust" })).toBeNull();
});
