import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Browser, Page } from "../apps/web/node_modules/playwright";
import type { Discovery } from "./gate-agent-controls";

const LOADS = 3;

// what zeta wrote for chats: session folders, and rows in every project's sessions.jsonl
async function zetaSessions(home: string) {
  const folders = await readdir(join(home, "sessions"), { withFileTypes: true }).then((entries) => entries.filter((entry) => entry.isDirectory()).length, () => 0);
  let rows = 0;
  for (const project of await readdir(join(home, "projects")).catch(() => [] as string[]))
    rows += (await readFile(join(home, "projects", project, "sessions.jsonl"), "utf8").catch(() => "")).split("\n").filter((line) => line.trim()).length;
  return { folders, rows };
}

// a page load is not a send: loading home, a page, /questions and a deep link LOADS times each makes no zeta session, also
// when home's chat is lost to this zeta and when another tab holds the page's newest chat; one send makes exactly one.
// `zetaHome` is the home of the zeta `discovery` names (a temp home of this gate), never a real one.
export async function gateNoEmptyChat(browser: Browser, origin: string, discovery: Discovery, zetaHome: string, pageRoute: string) {
  const holder = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const visitor = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  try {
    for (const tab of [holder, visitor]) {
      tab.setDefaultTimeout(20_000);
      // this gate's zeta, with achilles' own pages_root: the tab registers the pages project there, so chats get sessions.jsonl rows
      await tab.route("**/api/zeta/discovery", async (route) => route.fulfill({ json: { ...await (await route.fetch()).json(), ...discovery } }));
    }
    const sessionsNow = () => zetaSessions(zetaHome);
    const expectSessions = async (expected: { folders: number; rows: number }, label: string) => {
      const now = await sessionsNow();
      if (now.folders !== expected.folders || now.rows !== expected.rows) throw new Error(`${label}: expected ${JSON.stringify(expected)} zeta sessions, got ${JSON.stringify(now)}`);
    };
    // the page settled: its chat or its new-chat box shows, and a create that would follow the load has had time to start
    const load = async (tab: Page, path: string) => {
      await tab.goto(`${origin}${path}`);
      await tab.locator('.empty-chat, .chat-header [data-session-id]').first().waitFor();
      // the page polls its records, so the network never goes idle: wait a fixed time instead
      await Bun.sleep(2_000);
    };
    const loadEach = async (tab: Page, paths: string[], label: string) => {
      for (const path of paths) for (let n = 0; n < LOADS; n += 1) {
        await load(tab, path);
        await expectSessions(before, `${label}: load ${n + 1} of ${path}`);
      }
    };
    const send = async (tab: Page, text: string) => {
      const field = tab.getByRole("textbox", { name: "message" });
      await field.fill(text);
      await field.press("Enter");
      await tab.getByText("fixture reply", { exact: true }).first().waitFor().catch(async (error) => {
        throw new Error(`${error}\nno reply to "${text}" at ${tab.url()}: ${await tab.locator("main").innerText().catch(() => "")}`);
      });
    };
    let before = await sessionsNow();
    // home's chats belong to another zeta, so this zeta has lost them all
    await loadEach(holder, ["/", pageRoute, "/questions"], "lost home chat");
    await load(holder, "/");
    await send(holder, "no empty chat: first send");
    const held = new URL(holder.url()).searchParams.get("chat");
    if (!held) throw new Error("the first send did not name its chat in the url");
    before = { folders: before.folders + 1, rows: before.rows + 1 };
    await expectSessions(before, "the first send");
    // the holder tab keeps home's newest chat; another tab loads every route, and a deep link to the held chat reads it
    await loadEach(visitor, ["/", pageRoute, "/questions", `/?chat=${held}`], "newest chat held by another tab");
    await load(visitor, "/");
    if (!await visitor.locator(".empty-chat").count()) throw new Error("home with its newest chat held elsewhere did not show the new-chat box");
    await send(visitor, "no empty chat: second tab send");
    before = { folders: before.folders + 1, rows: before.rows + 1 };
    await expectSessions(before, "the second tab's first send");
    console.log(`no empty chat: ${LOADS} loads each of /, ${pageRoute}, /questions and a deep link made no zeta session (lost home chat, held newest chat); each first send made exactly one`);
  } finally {
    await holder.close();
    await visitor.close();
  }
}
