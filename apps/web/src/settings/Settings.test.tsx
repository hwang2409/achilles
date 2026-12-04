import "../test-dom";
import { afterEach, expect, spyOn, test } from "bun:test";
import type { ZetaClient } from "@fulcrum/zeta";
import * as negotiation from "../zeta/connection";

const { cleanup, render, screen, waitFor } = await import("@testing-library/react");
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

test.each([false, true])("new-chat approvals are read-only (enforced: %s)", (enforceApprovals) => {
  const hello = spyOn(negotiation, "approvalHello").mockReturnValue({ enforceApprovals, defaultMode: enforceApprovals ? "ask" : "allow", persistentGrantsAllowed: !enforceApprovals });
  try {
    mount({});
    expect(screen.getByText(enforceApprovals ? "This server enforces approvals." : "Zeta's current default for new chats. Global changes are not available here yet.")).toBeTruthy();
    expect(screen.getByText(enforceApprovals ? "Ask first" : "Yolo")).toBeTruthy();
    expect(screen.queryByRole("combobox")).toBeNull();
  } finally { hello.mockRestore(); }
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
