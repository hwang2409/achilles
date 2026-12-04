import type { Page } from "../../apps/web/node_modules/playwright";

/** What the journeys need from the gate run: tabs, achilles' origin, a wait, the scripted zeta's release
 * files for "hold <name>" turns, and an achilles restart on the same port. */
export type Gate = {
  /** A new 1440x900 browser tab; the journey runner closes it after the journey (and shows its text if the journey failed). */
  tab: () => Promise<Page>; origin: string; waitFor: (check: () => Promise<boolean>, label: string) => Promise<void>;
  release: (name: string) => Promise<void>; restartAchilles: (page: Page) => Promise<void>;
};
type Journey = (name: string, run: () => Promise<void>) => Promise<void>;

/** A chat tab with the roles and labels the app gives it. */
export function chatTab(page: Page) {
  const composer = page.getByRole("textbox", { name: "Message zeta", exact: true });
  const sessionId = () => /\/chats\/([^/?#]+)$/.exec(new URL(page.url()).pathname)?.[1] ?? null;
  return {
    page, composer, sessionId,
    stop: page.getByRole("button", { name: "Stop the running turn", exact: true }),
    queue: page.getByRole("list", { name: "Submitted messages" }),
    status: page.getByRole("contentinfo", { name: "Workspace status" }),
    chats: page.getByRole("list", { name: "Chats" }),
    /** Types and sends with Enter (the default "Enter sends" setting). */
    async send(text: string) {
      await composer.click();
      await composer.fill(text);
      await composer.press("Enter");
    },
    /** Opens a new chat, sends its first message, and waits for the tab to become that chat's tab. */
    async create(text: string, reply = `reply: ${text}`) {
      await page.getByRole("complementary", { name: "Workspace sidebar" }).getByRole("link", { name: "New chat", exact: true }).click();
      await page.waitForURL((url) => url.pathname === "/chats/new");
      await this.send(text);
      await page.waitForURL((url) => /^\/chats\/(?!new$)[^/]+$/.test(url.pathname), { timeout: 20_000 });
      if (reply) await this.text(reply).waitFor();
      return sessionId()!;
    },
    text: (text: string | RegExp) => page.getByRole("main").getByText(text).first(),
  };
}

export async function chatJourneys(gate: Gate, journey: Journey) {
  // each journey starts in a fresh tab on home
  const fresh = async () => {
    const page = await gate.tab();
    await page.goto(gate.origin);
    return { page, tab: chatTab(page) };
  };
  await journey("open chat from sidebar tree and palette, reload to the same session", async () => {
    const { page, tab } = await fresh();
    const first = await tab.create("first gate chat");
    const second = await tab.create("second gate chat");
    await tab.chats.getByRole("link", { name: "first gate chat" }).click();
    await page.waitForURL(`${gate.origin}/chats/${first}`);
    await tab.text("reply: first gate chat").waitFor();
    await page.keyboard.press("Control+K");
    const search = page.getByRole("combobox", { name: "Go to chat, page, or command" });
    await search.fill("second gate");
    await page.getByRole("dialog", { name: "Command palette" }).getByRole("option", { name: /second gate chat/ }).first().waitFor();
    await search.press("Enter");
    await page.waitForURL(`${gate.origin}/chats/${second}`);
    await tab.text("reply: second gate chat").waitFor();
    await page.reload();
    await tab.text("reply: second gate chat").waitFor();
    if (tab.sessionId() !== second) throw new Error(`reload left the chat: ${page.url()}`);
    const shown = await page.locator("[data-session-id]").getAttribute("data-session-id");
    if (shown !== second) throw new Error(`the chat view names session ${shown}, not ${second}`);
    await gate.waitFor(() => tab.composer.isEditable(), "composer editable after reload");
  });

  await journey("send, stream, stop, steer and queue", async () => {
    const { page, tab } = await fresh();
    await tab.create("stream one", "");
    // a line shows while later lines are still on their way
    await tab.text("stream line 00").waitFor();
    if (await tab.text("stream done").isVisible()) throw new Error("the reply did not stream: it arrived whole");
    await tab.text("stream done").waitFor();
    await tab.send("hold stop1");
    await tab.text("hold stop1 started").waitFor();
    await tab.stop.click();
    await tab.stop.waitFor({ state: "detached" });
    await gate.release("stop1");
    await page.getByRole("button", { name: "Send message", exact: true }).waitFor();
    await Bun.sleep(1_000);
    if (await tab.text("hold stop1 finished").count()) throw new Error("the stopped turn finished anyway");
    // a message sent while a turn runs steers it; one more while that waits is queued behind it
    await tab.send("hold steer1");
    await tab.text("hold steer1 started").waitFor();
    await page.getByRole("button", { name: "Steer the running turn", exact: true }).waitFor();
    await tab.send("steer note");
    await tab.queue.getByText("next step").waitFor();
    await tab.send("queued note");
    await tab.queue.getByText("queued", { exact: true }).waitFor();
    await gate.release("steer1");
    await tab.text("hold steer1 finished").waitFor();
    await tab.text("reply: steer note").waitFor();
    await tab.text("reply: queued note").waitFor();
    await tab.queue.waitFor({ state: "detached" });
  });

  await journey("approve once and deny", async () => {
    const { page, tab } = await fresh();
    const pending = page.getByRole("status", { name: "Waiting for approval to run read" });
    await tab.create("tool once", "");
    await pending.getByRole("button", { name: "Allow once", exact: true }).click();
    await tab.text("tool result ok").waitFor();
    await pending.waitFor({ state: "detached" });
    await tab.send("tool deny");
    await pending.getByRole("button", { name: "Deny", exact: true }).click();
    await tab.text("tool result refused").waitFor();
    await pending.waitFor({ state: "detached" });
  });

  await journey("achilles restart mid-session", async () => {
    const { page, tab } = await fresh();
    const id = await tab.create("restart chat");
    await tab.send("hold restart1");
    await tab.text("hold restart1 started").waitFor();
    await gate.restartAchilles(page);
    await gate.release("restart1");
    await tab.text("hold restart1 finished").waitFor();
    await tab.send("after restart");
    await tab.text("reply: after restart").waitFor();
    await page.reload();
    await tab.text("reply: after restart").waitFor();
    if (tab.sessionId() !== id) throw new Error(`the chat changed across the restart: ${page.url()}`);
  });
}
