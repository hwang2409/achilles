import "../test-dom";
import { afterEach, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import type { ZetaClient } from "@fulcrum/zeta";
import { AuthRecovery, AuthRecoveryContext } from "./AuthRecovery";

afterEach(cleanup);

const row = (account: string, current: boolean) => ({ account, label: account.split(":")[1], detail: null, available: true, current, default: false });
function zeta(switchReply: () => unknown = () => ({ account: "codex:spare" })) {
  const calls: [string, unknown][] = [];
  let current = "codex:work";
  const client = {
    features: [],
    request: async (method: string, params: { account?: string }) => {
      calls.push([method, params]);
      if (method === "account_list") return { accounts: [row("codex:work", current === "codex:work"), row("codex:spare", current === "codex:spare")] };
      const reply = switchReply();
      if (reply instanceof Error) throw reply;
      current = params.account!;
      return reply;
    },
  } as unknown as ZetaClient;
  return { client, calls, switches: () => calls.filter(([method]) => method === "account_switch") };
}
async function mount(client: ZetaClient | null, live = () => true) {
  const ui = render(<AuthRecoveryContext.Provider value={{ id: "err-1", sessionId: "s-1", client, live, reason: "read-only · zeta is full" }}><AuthRecovery id="err-1" /></AuthRecoveryContext.Provider>);
  await act(async () => {});
  const click = (name: RegExp) => act(async () => { fireEvent.click(ui.getByRole("button", { name })); });
  return { ui, click };
}

test("switch goes out only after the review, once, for this chat's session, and says the failed request was not retried", async () => {
  const z = zeta();
  const { ui, click } = await mount(z.client);
  expect(ui.container.textContent).toContain("codex:work failed to sign in");
  expect(ui.getByRole("link", { name: "Sign in to codex:work again" }).getAttribute("href")).toBe("/settings?from=%2Fchats%2Fs-1#accounts");
  await click(/^Switch this chat to codex:spare/);
  expect(z.switches()).toEqual([]);
  await click(/^Keep codex:work/);
  await click(/^Switch this chat to codex:spare/);
  await act(async () => { const confirm = ui.getByRole("button", { name: /^Switch to codex:spare/ }); fireEvent.click(confirm); fireEvent.click(confirm); });
  expect(z.switches()).toEqual([["account_switch", { session_id: "s-1", account: "codex:spare" }]]);
  expect(ui.getByRole("status").textContent).toContain("The failed request was not retried");
});

test("control moved after the review: nothing goes out and the reason shows; a busy zeta says to wait", async () => {
  const moved = zeta();
  const first = await mount(moved.client, () => false);
  await first.click(/^Switch this chat to codex:spare/);
  await first.click(/^Switch to codex:spare/);
  expect(moved.switches()).toEqual([]);
  expect(first.ui.getByRole("alert").textContent).toBe("read-only · zeta is full");
  cleanup();

  const busy = zeta(() => Object.assign(new Error("busy"), { code: -32004 }));
  const second = await mount(busy.client);
  await second.click(/^Switch this chat to codex:spare/);
  await second.click(/^Switch to codex:spare/);
  expect(second.ui.getByRole("alert").textContent).toBe("zeta is busy. Switch again when the running work ends.");
});

test("a tab that does not control the chat reads nothing, and its switch is disabled with the reason", async () => {
  const z = zeta();
  const { ui, click } = await mount(null);
  const button = ui.getByRole("button", { name: /^Switch this chat/ });
  expect(button.getAttribute("aria-disabled")).toBe("true");
  expect(document.getElementById(button.getAttribute("aria-describedby")!)?.textContent).toBe("read-only · zeta is full");
  await click(/^Switch this chat/);
  expect(z.calls).toEqual([]);
  expect(ui.queryByRole("group")).toBeNull();
});
