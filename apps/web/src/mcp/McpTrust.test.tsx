import "../test-dom";
// @ts-expect-error Bun supplies this module at test time; the web project does not install Bun types.
import { afterEach, expect, test } from "bun:test";
import type { ZetaClient } from "@fulcrum/zeta";
import { createMcpOwner } from "./mcpOwner";
import { projectMcpList, type McpRow } from "./mcpReads";
import { McpActions } from "./McpActions";
import { McpAdd } from "./McpAdd";
import { McpAuth } from "./McpAuthActions";
import { ConnectionDetail } from "./McpViews";
import * as mcpModule from "./McpModule";
import { withReviews } from "../surface/testReviews";
// bun links CommonJS react-dom before this file's imports run, so it loads only after the DOM above exists.
const { act, cleanup, fireEvent, render: bare, within } = await import("@testing-library/react");
const render = withReviews(bare);

afterEach(() => { cleanup(); document.body.replaceChildren(); });

// zeta #1667 (pin 5cbbe3b8): a project definition of every transport needs trust before sessions use, test, or sign in to it;
// user scope never does. zeta has no sse transport: it lists an sse definition as malformed and omits its transport.
const a = "a".repeat(64), b = "b".repeat(64);
const configs = {
  stdio: { transport: "stdio", command: "<redacted>" },
  http: { transport: "streamable-http", url: "<redacted-url>" },
  "http+oauth": { transport: "streamable-http", url: "<redacted-url>", auth: { type: "oauth" } },
  "sse+oauth": { url: "<redacted-url>", auth: { type: "oauth" } },
} as const;
type Kind = keyof typeof configs;
const wire = (scope: "user" | "project", kind: Kind, trusted: boolean, enabled = true) => ({ name: "fixture", scope, enabled, trusted,
  status: kind.startsWith("sse") ? "malformed" : !enabled ? "disabled" : scope === "project" && !trusted ? "pending trust" : "configured", auth: "none", tool_count: null, config: configs[kind] });
const listed = (...items: object[]) => ({ revision: b, data: { items } });

function owner() {
  const request = (method: string, params: { mutation?: { scope: "user" | "project"; command?: string } }) => {
    if (method === "mcp_server_list") return listed();
    const added = params.mutation;
    if (method === "mcp_server_add" && added) return { ...listed(wire(added.scope, added.command ? "stdio" : "http", added.scope === "user")),
      restart: { serve: false, sessions: [], complete: true } };
    throw new Error(`unexpected ${method}`);
  };
  const client = { request } as unknown as ZetaClient;
  return createMcpOwner({ live: () => client, acquire: async () => client, canRead: () => true, supports: () => true });
}

// expected per the rule: needs trust exactly when scope is project and the row is not trusted.
type Detail = { trust: "Trust" | "Untrust" | null; test: "blocked" | "offered" | "absent"; signIn: "shown" | "hidden" | "absent";
  sessions: "Off until trusted" | "enabled" | "disabled"; toggle: "Enable" | "Disable" | null };
const details: Array<[string, "user" | "project", Kind, boolean, boolean, Detail]> = [];
for (const scope of ["user", "project"] as const) for (const kind of Object.keys(configs) as Kind[]) for (const trusted of [true, false]) for (const enabled of [true, false]) {
  const needs = scope === "project" && !trusted;
  details.push([`${scope} ${kind} ${trusted ? "trusted" : "untrusted"} ${enabled ? "enabled" : "disabled"}`, scope, kind, trusted, enabled, {
    trust: scope === "project" ? trusted ? "Untrust" : "Trust" : null,
    // untrusted, no new session gets the connection whatever its stored flag, so the state never reads "enabled" and has no toggle
    sessions: needs ? "Off until trusted" : enabled ? "enabled" : "disabled",
    toggle: needs ? null : enabled ? "Disable" : "Enable",
    // McpModule renders the test block only for a known transport, so a malformed sse row has none.
    test: kind.startsWith("sse") ? "absent" : needs ? "blocked" : "offered",
    signIn: !kind.includes("oauth") ? "absent" : needs ? "hidden" : "shown",
  }]);
}

for (const [name, scope, kind, trusted, enabled, expected] of details) test(`detail: ${name}`, () => {
  const row = projectMcpList(listed(wire(scope, kind, trusted, enabled)), scope)![0] as McpRow;
  const mcp = owner();
  const heading = { current: null };
  const ui = render(<>
    {row.config.oauth && <McpAuth owner={mcp} row={row} revision={b} online heading={heading} />}
    <McpActions owner={mcp} row={row} revision={b} online heading={heading} />
  </>);
  const auth = ui.container.querySelector<HTMLElement>(".mcp-auth");
  const signIn = auth && within(auth).queryByRole("button", { name: "Sign in" });
  const actions = within(ui.getByRole("region", { name: "configuration actions" }));
  expect(ui.container.querySelector(".mcp-actions .confirmation-row")!.textContent).toBe(`new sessions${expected.sessions}${expected.toggle ?? ""}`);
  expect(actions.queryByRole("button", { name: /^(Enable|Disable)$/ })?.textContent ?? null).toBe(expected.toggle);
  expect(auth ? signIn ? "shown" : "hidden" : "absent").toBe(expected.signIn);
  if (expected.signIn === "hidden") expect(auth!.textContent).toContain("Trust this project connection before signing in.");
  // a saved credential can still be deleted: zeta does not ask for trust to log out.
  if (auth) expect(within(auth).getByRole("button", { name: "Delete saved sign-in" })).toBeTruthy();
  expect(ui.queryByRole("button", { name: /^(Trust|Untrust)$/ })?.textContent ?? null).toBe(expected.trust);
  // read after the behavior assertions above, so the unchanged base still reaches them
  const McpTest = (mcpModule as Record<string, unknown>).McpTest as typeof mcpModule.McpTest;
  if (expected.test === "absent") return;
  cleanup();
  const test = render(<McpTest owner={mcp} row={row} revision={b} online heading={heading} last={null} setLast={() => {}} />);
  expect(test.queryByRole("button", { name: "Test connection" }) ? "offered" : "blocked").toBe(expected.test);
  if (expected.test === "blocked") expect(test.container.textContent).toContain("Trust this project connection before testing it.");
});

const effects = {
  project: "A separate trust review is required before new sessions can use this connection. Nothing runs now.",
  stdio: "new sessions can start this local process when enabled. nothing runs now.",
  http: "new sessions can contact this remote server when enabled. no network request is made now.",
};
for (const scope of ["user", "project"] as const) for (const transport of ["stdio", "http"] as const) test(`add: ${scope} ${transport}`, async () => {
  const snapshot = { effective: { rows: [], revision: a, at: 0 }, user: { rows: [], revision: a, at: 0 }, project: { rows: [], revision: a, at: 0 } };
  const ui = render(<McpAdd owner={owner()} snapshot={snapshot} defaultScope={scope} online reviewTrust={() => {}} close={() => {}} />);
  fireEvent.change(ui.getByLabelText("transport"), { target: { value: transport } });
  fireEvent.change(ui.getByLabelText("connection name"), { target: { value: "fixture" } });
  fireEvent.change(ui.getByLabelText(transport === "stdio" ? "local command" : "HTTP URL"), { target: { value: "synthetic" } });
  fireEvent.click(ui.getByRole("button", { name: "Review connection" }));
  const dialog = within(ui.getByRole("dialog", { name: "Review new connection" }));
  expect(dialog.getByText(scope === "project" ? effects.project : effects[transport])).toBeTruthy();
  fireEvent.click(dialog.getByRole("checkbox"));
  await act(async () => { fireEvent.click(dialog.getByRole("button", { name: "Add connection" })); });
  expect(Boolean(ui.queryByRole("button", { name: "open connection to review trust" }))).toBe(scope === "project");
});

for (const [name, kind, trusted, enabled, label] of [
  ["trusted enabled", "stdio", true, true, "configured"],
  ["trusted disabled", "stdio", true, false, "off"],
  ["untrusted enabled", "stdio", false, true, "Needs trust"],
  ["untrusted disabled", "stdio", false, false, "Needs trust"],
  ["malformed untrusted disabled", "sse+oauth", false, false, "invalid definition"],
] as const) test(`badge: project ${name}`, () => {
  const row = projectMcpList(listed(wire("project", kind, trusted, enabled)), "project")![0] as McpRow;
  const ui = render(<ConnectionDetail row={row} detailOpen offline={false} heading={{ current: null }} shadows={() => null} detailList={null}
    project go={() => {}} failure={() => null} tested={null} back="/connections"><></></ConnectionDetail>);
  expect(ui.container.querySelector(".mcp-detail-meta .mcp-status")!.textContent).toBe(label);
});
