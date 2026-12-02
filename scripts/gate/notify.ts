import type { Browser, Page } from "../../apps/web/node_modules/playwright";

type Shown = { title: string; tag?: string };
declare global { interface Window { __notes: Shown[]; __asks: number; __visibility: DocumentVisibilityState; __clickNote(index: number): void } }

// The browser side of each tab: a Notification that records what it shows (the permission starts unanswered and the first
// ask grants it), and a visibility the gate sets, because every headless page reports "visible".
function fakeBrowser() {
  // a new tab runs this first on about:blank, whose opaque origin has no storage
  if (location.origin === "null") return;
  const notes: Shown[] = [];
  const objects: { onclick: ((event: Event) => void) | null }[] = [];
  let permission: NotificationPermission = localStorage.getItem("gate:permission") as NotificationPermission | null ?? "default";
  class GateNotification extends EventTarget {
    onclick: ((event: Event) => void) | null = null;
    static get permission() { return permission; }
    static async requestPermission() { window.__asks++; permission = "granted"; localStorage.setItem("gate:permission", permission); return permission; }
    constructor(title: string, options?: NotificationOptions) { super(); notes.push({ title, tag: options?.tag }); objects.push(this); }
    close() {}
  }
  Object.assign(window, { Notification: GateNotification, __notes: notes, __asks: 0, __visibility: sessionStorage.getItem("gate:visibility") ?? "visible",
    __clickNote: (index: number) => objects[index]!.onclick?.(new Event("click")) });
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => window.__visibility });
  Object.defineProperty(document, "hidden", { configurable: true, get: () => window.__visibility === "hidden" });
}

const setVisibility = (page: Page, state: DocumentVisibilityState) => page.evaluate((state) => {
  window.__visibility = state;
  sessionStorage.setItem("gate:visibility", state);
  document.dispatchEvent(new Event("visibilitychange"));
}, state);
const notes = (page: Page) => page.evaluate(() => window.__notes.map((note) => note.title)).catch(() => [] as string[]);

/**
 * Browser notifications for chat rows another tab writes (PATCH plus the achilles:chats broadcast). Proves: off by
 * default, one permission ask, a hidden leader tab shows "<title> needs you" once, a visible tab shows nothing, list
 * reloads and a page reload repeat nothing, a closed leader hands over and says "finished", and a click opens the chat.
 */
export async function gateNotifications(browser: Browser, origin: string, waitFor: (check: () => Promise<boolean>, label: string) => Promise<void>, watch: (page: Page) => void) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  context.on("page", watch);
  await context.addInitScript(fakeBrowser);
  // these tabs reach no zeta: a tab with zeta checks "running" and "approval" rows it does not hold with zeta on each
  // list load and stores zeta's answer, and these fixture chats have no zeta session. the chat list still loads
  await context.route("**/api/zeta/discovery", (route) => route.fulfill({ status: 503, body: "no zeta in this journey" }));
  const ids = [`gate-notify-${crypto.randomUUID()}`, `gate-notify-${crypto.randomUUID()}`];
  const [a, b, writer] = [await context.newPage(), await context.newPage(), await context.newPage()];
  try {
    for (const page of [a, b, writer]) page.setDefaultTimeout(20_000);
    // the writer is a same-origin document that is not the app, so it never notifies
    await writer.goto(`${origin}/api/chats?limit=1`);
    const write = (id: string, body: object) => writer.evaluate(async ({ id, body }) => {
      const response = await fetch(`/api/chats/${encodeURIComponent(id)}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      if (!response.ok) throw new Error(`PATCH ${id} answered ${response.status}`);
      const channel = new BroadcastChannel("achilles:chats");
      channel.postMessage(id);
      channel.close();
    }, { id, body });
    for (const [index, id] of ids.entries()) {
      const created = await writer.evaluate(async (id) => (await fetch("/api/pages/home/chats", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ session_id: id, purpose: "chat" }) })).status, id);
      if (created !== 200) throw new Error(`could not register ${id}: ${created}`);
      await write(id, { message: true, first_message: `notify fixture ${index + 1}`, last_state: "running" });
    }
    // the sidebar row of a fixture chat, with its state word when `state` is given
    const listed = (page: Page, index: number, state: string | null) => async () => {
      const row = page.getByRole("list", { name: "Chats" }).getByRole("link", { name: new RegExp(`^notify fixture ${index + 1}\\b`) });
      if (await row.count() !== 1) return false;
      return state === null || (await row.textContent({ timeout: 500 }).catch(() => ""))!.includes(state);
    };
    await a.goto(origin);
    await waitFor(listed(a, 0, null), "tab a lists the notify fixtures");

    // off by default: a hidden tab shows nothing
    await setVisibility(a, "hidden");
    await write(ids[0]!, { last_state: "approval" });
    await waitFor(listed(a, 0, "approval"), "tab a follows the approval with notifications off");
    if ((await notes(a)).length) throw new Error(`notifications are on by default: ${await notes(a)}`);
    await write(ids[0]!, { last_state: "running" });
    await setVisibility(a, "visible");

    // turning it on asks the browser once; off and on again does not ask again
    await a.goto(`${origin}/settings`);
    const toggle = a.getByRole("switch", { name: "Show notifications" });
    if (await toggle.isChecked()) throw new Error("the notifications switch is not off by default");
    await toggle.click();
    await waitFor(() => toggle.isChecked(), "notifications switch turns on");
    await toggle.click();
    await waitFor(async () => !await toggle.isChecked(), "notifications switch turns off");
    await toggle.click();
    await waitFor(() => toggle.isChecked(), "notifications switch turns on again");
    if (await a.evaluate(() => window.__asks) !== 1) throw new Error(`the browser was asked ${await a.evaluate(() => window.__asks)} times, not once`);
    await a.goto(origin);
    await waitFor(listed(a, 0, "running"), "tab a lists the notify fixtures again");

    // b opens last, so it leads; with both hidden, one approval shows one notification, in b
    await b.goto(origin);
    await waitFor(listed(b, 0, null), "tab b lists the notify fixtures");
    for (const page of [a, b]) await setVisibility(page, "hidden");
    await write(ids[0]!, { last_state: "approval" });
    await waitFor(async () => (await notes(b)).length > 0, "the leader tab shows a notification");
    await waitFor(listed(a, 0, "approval"), "tab a sees the approval");
    await waitFor(listed(b, 0, "approval"), "tab b sees the approval");
    const shown = [await notes(a), await notes(b)];
    if (JSON.stringify(shown) !== JSON.stringify([[], ["notify fixture 1 needs you"]])) throw new Error(`expected one notification in the leader tab: ${JSON.stringify(shown)}`);

    // reloads of the list (another write's broadcast, focus) and a page reload of b repeat nothing
    await write(ids[1]!, { title: "notify fixture 2" });
    for (const page of [a, b]) await page.evaluate(() => dispatchEvent(new Event("focus")));
    await b.reload();
    await waitFor(listed(b, 0, "approval"), "tab b lists the approval after a reload");
    await write(ids[1]!, { title: null });
    // settle window for an absence check: a repeated note would show within one list load
    await a.waitForTimeout(1_000);
    if ((await notes(a)).length || (await notes(b)).length) throw new Error(`a reload repeated a notification: ${JSON.stringify([await notes(a), await notes(b)])}`);

    // a visible leader shows nothing: b is shown, so it leads, and a stays hidden
    await setVisibility(b, "visible");
    await write(ids[1]!, { last_state: "approval" });
    await waitFor(listed(a, 1, "approval"), "tab a sees the second approval");
    await waitFor(listed(b, 1, "approval"), "tab b sees the second approval");
    await a.waitForTimeout(500);
    if ((await notes(a)).length || (await notes(b)).length) throw new Error(`a notification showed while an achilles tab was visible: ${JSON.stringify([await notes(a), await notes(b)])}`);

    // the leader closes: a leads; a finished run (approval, running, idle) says "finished" once
    await b.close();
    await write(ids[1]!, { last_state: "running" });
    await waitFor(listed(a, 1, "running"), "tab a sees the second chat run");
    await write(ids[1]!, { last_state: "idle" });
    await waitFor(async () => (await notes(a)).length > 0, "the new leader shows a notification");
    await a.waitForTimeout(500);
    if (JSON.stringify(await notes(a)) !== JSON.stringify(["notify fixture 2 finished"])) throw new Error(`expected one finished notification in tab a: ${JSON.stringify(await notes(a))}`);

    // a new approval of the first chat, then a click: the tab opens that chat
    await write(ids[0]!, { last_state: "running" });
    await waitFor(listed(a, 0, "running"), "tab a sees the first chat run again");
    await write(ids[0]!, { last_state: "approval" });
    await waitFor(async () => (await notes(a)).length === 2, "a second approval shows a second notification");
    await a.evaluate(() => window.__clickNote(1));
    await a.waitForURL(`${origin}/chats/${ids[0]}`);
  } catch (error) {
    // what the app tabs showed: synthetic text only
    const shown = await Promise.all([a, b].map((page) => page.locator("body").innerText({ timeout: 2_000 }).catch(() => "<closed>")));
    throw new Error(`notifications failed\n--- tab a ---\n${shown[0]!.slice(0, 2_000)}\n--- tab b ---\n${shown[1]!.slice(0, 2_000)}`, { cause: error });
  } finally {
    await context.close();
  }
}
