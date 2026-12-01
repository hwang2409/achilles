import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "../../apps/web-next/node_modules/playwright";
import { zetaEnv } from "../zetaEnv";
import { chatTab } from "./chat";
import { zeta, type createHarness } from "./harness";

type Harness = Awaited<ReturnType<typeof createHarness>>;

// a chat whose account fails to sign in shows its recovery; after a review it switches to the other signed-in account,
// and the next message gets a reply. own temp homes; the provider is zeta's scripted one, so nothing goes online.
// this achilles is the run's first: it picks the port every later achilles reuses.
export async function gateAccountSwitch(openTab: () => Promise<Page>, harness: Harness, env: NodeJS.ProcessEnv) {
  const { temp, start, waitFor, waitForExit, readDiscovery, startAchilles } = harness;
  const authHome = join(temp, "auth");
  const authDiscovery = join(authHome, "run/serve.ws.json");
  const authAccounts = join(temp, "auth-accounts");
  const authPagesRoot = join(temp, "auth-achilles", "pages");
  const oauthPath = (name: string) => join(authAccounts, "accounts/anthropic", name, "oauth.json");
  const authEnv: NodeJS.ProcessEnv = {
    ...env,
    ZETA_HOME: authHome,
    ZETA_ACCOUNT_HOME: authAccounts,
    ACHILLES_HOME: join(temp, "auth-achilles"),
    ACHILLES_ZETA_DISCOVERY: authDiscovery,
    ACHILLES_ZETA_HOME: authHome,
    ZETA_ALLOW_API_KEY: "0",
  };
  const serve = async (scripted: boolean) => {
    await rm(authDiscovery, { force: true });
    await mkdir(authPagesRoot, { recursive: true, mode: 0o700 });
    const child = start("uv", ["run", "--project", zeta, "zeta", "serve", "--port", "0", "--ws", "0", "--ws-origin", harness.origin, "--provider", "claude"], zetaEnv({
      ...authEnv, ZETA_TEST_SCRIPTED_PROVIDER: scripted ? "1" : "0",
    }, { tempRoot: temp }), authPagesRoot);
    await waitFor(async () => await Bun.file(authDiscovery).exists(), "account zeta discovery");
    await readDiscovery(authDiscovery);
    return child;
  };
  const stop = async (child: ReturnType<typeof start>) => {
    child.kill("SIGTERM");
    if (!await waitForExit(child, 15_000)) throw new Error("account journey process did not exit");
  };
  const seedOAuth = async (name: string) => {
    await mkdir(join(oauthPath(name), ".."), { recursive: true, mode: 0o700 });
    await writeFile(oauthPath(name), JSON.stringify({ version: 1, access_token: "fake-access", refresh_token: "fake-refresh", expires_at: 4102444800 }), { mode: 0o600 });
  };
  await mkdir(authAccounts, { recursive: true, mode: 0o700 });
  const app = await startAchilles(authEnv, "account achilles", true);
  // zeta's first start sets up the empty account home; the accounts go in after it, and the restart reads them
  let zetaChild = await serve(false);
  await stop(zetaChild);
  await Bun.write(join(authHome, "mcp.json"), JSON.stringify({ servers: { achilles: { transport: "streamable-http", url: `${harness.origin}/mcp/` } } }));
  await writeFile(join(authAccounts, "accounts.json"), JSON.stringify({
    version: 1,
    accounts: { "anthropic:failed": { provider: "anthropic", name: "failed" }, "anthropic:working": { provider: "anthropic", name: "working" } },
    defaults: { anthropic: "anthropic:failed" },
  }), { mode: 0o600 });
  await seedOAuth("failed");
  await seedOAuth("working");
  // the chat starts on zeta's scripted provider: no turn of this journey goes online
  zetaChild = await serve(true);
  const page = await openTab();
  const tab = chatTab(page);
  const recovery = page.getByRole("region", { name: "This chat can't reach its account" });
  try {
    await page.goto(harness.origin);
    const id = await tab.create("fixture account chat", "you said: fixture account chat");
    const pin = async () => JSON.parse(await Bun.file(join(authHome, "sessions", id, "meta.json")).text()).selected_accounts.anthropic;
    if (await pin() !== "anthropic:failed") throw new Error("the chat did not start on anthropic:failed");
    // the real provider: the tab reopens the chat while its credential is there, then the credential goes. the next turn
    // is a real auth failure that sends no provider request
    await stop(zetaChild);
    zetaChild = await serve(false);
    await page.reload();
    await waitFor(() => tab.composer.isEditable(), "composer editable after the zeta restart");
    await rm(oauthPath("failed"));
    await tab.send("fixture account recovery");
    await recovery.waitFor();
    // back to the scripted provider for the reply after the switch. zeta reopens a chat only while its account has a
    // credential, so the failed account gets one back (a sign-in); the chat's last turn still failed, so it still offers the switch
    await stop(zetaChild);
    await seedOAuth("failed");
    zetaChild = await serve(true);
    await page.reload();
    await recovery.getByRole("button", { name: "Switch this chat to anthropic:working", exact: true }).click();
    await recovery.getByRole("group", { name: "Review the account switch" }).getByRole("button", { name: "Switch to anthropic:working", exact: true }).click();
    await recovery.getByText(/^Switched this chat to anthropic:working/).waitFor();
    await waitFor(async () => await pin() === "anthropic:working", "the chat's pin moved to anthropic:working");
    // a later turn must not reach the real provider either
    await rm(oauthPath("working"));
    await tab.send("reply after switch");
    await tab.text("you said: reply after switch").waitFor();
    await recovery.waitFor({ state: "detached" });
  } finally {
    await stop(zetaChild);
    await stop(app);
  }
}
