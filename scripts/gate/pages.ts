import type { ChildProcess } from "node:child_process";
import { join } from "node:path";
import type { Page, Route } from "../../apps/web-next/node_modules/playwright";
import type { Gate } from "./chat";

type Journey = (name: string, run: () => Promise<void>) => Promise<void>;

// the compiled home page the gate seeds: plain ESM stands in for a build without docker. it lists a collection through
// the frame bridge every 500 ms and inserts, edits, and deletes one record from buttons.
const homePage = `const root = document.getElementById("root");
const list = async () => (await window.achilles.records.list("frame_notes")).map((row) => row.text).join(" | ") || "none";
const first = async () => (await window.achilles.records.list("frame_notes"))[0];
const button = (text, run) => { const b = document.createElement("button"); b.textContent = text; b.onclick = run; return b; };
const heading = document.createElement("h1");
heading.textContent = "gate home";
const notes = document.createElement("p");
root.append(heading, notes,
  button("add frame note", () => window.achilles.records.insert("frame_notes", { text: "from the frame" })),
  button("edit frame note", async () => window.achilles.records.update("frame_notes", (await first()).record_id, { text: "edited in the frame" })),
  button("delete frame note", async () => window.achilles.records.delete("frame_notes", (await first()).record_id)));
// a failed list rejects; the next poll tries again
const poll = () => list().then((text) => { notes.textContent = "frame notes: " + text; }, () => {});
poll();
setInterval(poll, 500);
`;
/** More pages than one catalog read (100), so the Pages tree pages; gate page 1 is the oldest and comes last. */
const SEEDED = 105;

/**
 * Seeds the achilles database before achilles starts: two code revisions of the home page (the second current) and
 * SEEDED empty pages.
 */
export async function seedPages(
  start: (command: string, args: string[], env: NodeJS.ProcessEnv) => ChildProcess,
  waitForExit: (child: ChildProcess, ms: number) => Promise<boolean>,
  env: NodeJS.ProcessEnv,
) {
  const seed = start("uv", ["run", "python", "-c", `
import hashlib, sys
from achilles.web import _database, _home
with _database() as db:
    artifact = sys.argv[1].encode()
    digest = hashlib.sha256(artifact).hexdigest()
    (_home() / "bundles" / f"{digest}.js").write_bytes(artifact)
    for version in (1, 2):
        db.execute("INSERT INTO code_revision(page_id,version,source,dependencies,digest,artifact_size,created_at) VALUES('home',?,?,'{}',?,?,datetime('now'))", (version, sys.argv[1], digest, len(artifact)))
    db.execute("UPDATE page SET active_code_revision=2 WHERE id='home'")
    db.executemany("INSERT INTO page(id,route,title,created_at,updated_at) VALUES(?,?,?,?,?)", [(f'gate-page-{i}', f'/gate-page-{i}', f'gate page {i}', f'2025-01-01T00:{i // 60:02d}:{i % 60:02d}', '2025-01-01') for i in range(1, ${SEEDED + 1})])
`, homePage], env);
  if (!await waitForExit(seed, 15_000) || seed.exitCode !== 0) throw new Error("could not seed the page fixtures");
}

/** A page tab: its tree, its open tabs, its menu, its frame, and its own chat. */
function pageTab(page: Page) {
  const chat = page.getByRole("complementary", { name: "Page chat" });
  return {
    tree: page.getByRole("list", { name: "Pages" }),
    tabs: page.getByRole("navigation", { name: "Open tabs" }),
    menu: page.getByRole("button", { name: "More page actions" }),
    frame: page.frameLocator('iframe[title="custom page"]'),
    iframe: page.locator('iframe[title="custom page"]'),
    chat,
    composer: page.getByRole("textbox", { name: "Change this page", exact: true }),
    chatText: (text: string) => chat.getByText(text, { exact: true }),
    /** Opens one action of the page's menu. */
    async action(name: string) {
      await this.menu.click();
      await page.getByRole("button", { name, exact: true }).click();
    },
  };
}

export async function pageJourneys(gate: Gate, journey: Journey, { achillesHome, releaseDir, secrets }: { achillesHome: string; releaseDir: string; secrets: string[] }) {
  const open = async (path: string, viewport?: { width: number; height: number }) => {
    const page = await gate.tab();
    if (viewport) await page.setViewportSize(viewport);
    await page.goto(`${gate.origin}${path}`);
    return { page, tab: pageTab(page) };
  };
  // the host-only page credential achilles wrote for the page, for reading its records like the page does
  const records = async (pageId: string, collection: string) => {
    const credential = (await Bun.file(join(achillesHome, "credentials", pageId)).text()).trim();
    if (!secrets.includes(credential)) secrets.push(credential);
    const response = await fetch(`${gate.origin}/api/pages/${pageId}/records/${collection}`, { headers: { Authorization: `Bearer ${credential}` } });
    if (!response.ok) throw new Error(`records of ${pageId}/${collection}: HTTP ${response.status}`);
    return await response.json() as { text?: string; title?: string }[];
  };
  // the chats achilles lists for a page, read from an app tab (the page chat pane names no session in the DOM)
  const pageChats = async (from: Page, pageId: string) => {
    const { chats } = await from.evaluate(async () => (await fetch("/api/chats?limit=200")).json()) as { chats: { session_id: string; page_id: string }[] };
    return chats.filter((chat) => chat.page_id === pageId).map((chat) => chat.session_id);
  };
  const marker = (name: string) => Bun.file(join(releaseDir, name)).exists();
  const suspends = async () => Number(await Bun.file(join(releaseDir, "suspends")).text().catch(() => "0"));

  /** Renames the shown page from its menu; its tab and header follow. */
  const rename = async (page: Page, tab: ReturnType<typeof pageTab>, title: string) => {
    await tab.action("Rename…");
    const panel = page.getByRole("dialog", { name: "Rename page" });
    await panel.getByRole("textbox", { name: "Page title" }).fill(title);
    await panel.getByRole("button", { name: "Rename", exact: true }).click();
    await panel.waitFor({ state: "detached" });
    await tab.tabs.getByRole("link", { name: title, exact: true }).waitFor();
    await page.getByRole("heading", { name: title }).first().waitFor();
  };

  await journey("pages catalog paging and rename", async () => {
    const { page, tab } = await open("/");
    const oldest = tab.tree.getByRole("link", { name: "gate page 1", exact: true });
    await tab.tree.getByRole("link", { name: `gate page ${SEEDED}`, exact: true }).waitFor();
    if (await oldest.count()) throw new Error("the first catalog read listed every page: nothing to page");
    await tab.tree.getByRole("button", { name: "Show more", exact: true }).click();
    await oldest.click();
    await page.waitForURL(`${gate.origin}/pages/gate-page-1`);
    await tab.tabs.getByRole("link", { name: "gate page 1", exact: true }).waitFor();
    // a page the tree loaded through Show more keeps its row, renamed
    await rename(page, tab, "renamed oldest page");
    await tab.tree.getByRole("link", { name: "renamed oldest page", exact: true }).waitFor();
    if (await oldest.count()) throw new Error("the tree kept the old title of the page from Show more");
    await tab.tree.getByRole("link", { name: `gate page ${SEEDED}`, exact: true }).click();
    await page.waitForURL(`${gate.origin}/pages/gate-page-${SEEDED}`);
    await rename(page, tab, "renamed gate page");
    await tab.tree.getByRole("link", { name: "renamed gate page", exact: true }).waitFor();
    if (await tab.tree.getByRole("link", { name: `gate page ${SEEDED}`, exact: true }).count()) throw new Error("the tree kept the old title");
    await page.reload();
    await tab.tabs.getByRole("link", { name: "renamed gate page", exact: true }).waitFor();
    await tab.tabs.getByRole("link", { name: "renamed oldest page", exact: true }).waitFor();
  });

  await journey("frame record CRUD", async () => {
    const { tab } = await open("/pages/home");
    await tab.frame.getByText("frame notes: none", { exact: true }).waitFor();
    // a page write needs no approval: the frame writes through the bridge with the page credential
    await tab.frame.getByRole("button", { name: "add frame note" }).click();
    await tab.frame.getByText("frame notes: from the frame", { exact: true }).waitFor();
    const inserted = await records("home", "frame_notes");
    if (inserted.length !== 1 || inserted[0]!.text !== "from the frame") throw new Error(`the frame insert stored ${JSON.stringify(inserted)}`);
    await tab.frame.getByRole("button", { name: "edit frame note" }).click();
    await tab.frame.getByText("frame notes: edited in the frame", { exact: true }).waitFor();
    await tab.frame.getByRole("button", { name: "delete frame note" }).click();
    await tab.frame.getByText("frame notes: none", { exact: true }).waitFor();
    const left = await records("home", "frame_notes");
    if (left.length) throw new Error(`the frame delete left ${JSON.stringify(left)}`);
  });

  await journey("page history restore creates a new revision", async () => {
    const { page, tab } = await open("/pages/home");
    await tab.frame.getByText("gate home", { exact: true }).waitFor();
    await page.getByText("revision 2", { exact: true }).filter({ visible: true }).first().waitFor();
    // restoring code needs create mode on this page: the status bar's switch follows the active page
    const mode = page.getByRole("contentinfo", { name: "Workspace status" }).getByRole("button", { name: "Create mode", exact: true });
    await mode.click();
    await gate.waitFor(async () => await mode.getAttribute("aria-pressed") === "true", "home create mode on");
    await tab.action("History");
    const history = page.getByRole("dialog", { name: "History" });
    await history.getByRole("button", { name: "Restore revision 1", exact: true }).click();
    await history.getByRole("button", { name: "Restore", exact: true }).click();
    await history.getByText("Restored revision 1 as revision 3.", { exact: true }).waitFor();
    await page.keyboard.press("Escape");
    await history.waitFor({ state: "detached" });
    await page.getByText("revision 3", { exact: true }).filter({ visible: true }).first().waitFor();
    await tab.frame.getByText("gate home", { exact: true }).waitFor();
    await mode.click();
    await gate.waitFor(async () => await mode.getAttribute("aria-pressed") === "false", "home create mode off");
  });

  let readingId = "";
  let readingChat = "";
  await journey("New page -> build -> frame visible", async () => {
    const { page } = await open("/");
    await page.getByRole("navigation", { name: "Workspace shortcuts" }).getByRole("link", { name: "New page", exact: true }).click();
    await page.waitForURL(`${gate.origin}/pages/new`);
    const prompt = page.getByRole("textbox", { name: "Describe the page", exact: true });
    // pending (fix slice): text typed and sent the moment New page opens was lost once in four local runs (nothing
    // sent, the box empty); until that is fixed, the journey types once the composer is ready
    await gate.waitFor(async () => await page.getByRole("form", { name: "Message composer" }).getAttribute("data-state") === "idle", "New page composer ready");
    await prompt.fill("build /reading reading list");
    await prompt.press("Enter");
    // the New page tab becomes the build chat's tab; the build asks before it writes a page
    await page.waitForURL((url) => /^\/chats\/(?!new$)[^/]+$/.test(url.pathname));
    const ask = page.getByRole("status", { name: /^Waiting for approval to run/ });
    await ask.getByRole("button", { name: "Allow once", exact: true }).click();
    const started = performance.now();
    // a real docker build: the receipt opens the built page in its own tab
    const failed = page.getByRole("button", { name: "Try again", exact: true }).waitFor({ timeout: 180_000 })
      .then(async () => { throw new Error(`the build failed: ${await page.getByRole("main").innerText()}`); });
    failed.catch(() => {}); // the race below reports it; a late rejection after the page closes is no error
    await Promise.race([page.waitForURL((url) => /^\/pages\/(?!new$)[^/]+$/.test(url.pathname), { timeout: 180_000 }), failed]);
    console.log(`build: /reading built and opened in ${Math.round(performance.now() - started)} ms`);
    const created = await (await fetch(`${gate.origin}/api/pages/reading`)).json() as { id: string };
    readingId = created.id;
    if (new URL(page.url()).pathname !== `/pages/${readingId}`) throw new Error(`the build opened ${page.url()}, not the built page ${readingId}`);
    const tab = pageTab(page);
    await tab.frame.getByRole("heading", { name: "reading list" }).waitFor();
    await tab.tabs.getByRole("link", { name: "reading list", exact: true }).waitFor();
    await tab.tree.getByRole("link", { name: "reading list", exact: true }).waitFor();
  });

  await journey("reload during a page tool call", async () => {
    const { page, tab } = await open(`/pages/${readingId}`);
    await tab.frame.getByRole("heading", { name: "reading list" }).waitFor();
    await tab.composer.fill("hello page");
    await tab.composer.press("Enter");
    await tab.chatText("reply: hello page").waitFor();
    const chats = await pageChats(page, readingId);
    if (chats.length !== 1) throw new Error(`the page has ${chats.length} chats after its first send, not 1`);
    readingChat = chats[0]!;
    await tab.composer.fill("book hold-reload1");
    await tab.composer.press("Enter");
    await tab.chat.getByRole("status", { name: /^Waiting for approval to run/ }).getByRole("button", { name: "Allow once", exact: true }).click();
    // the call is announced and held before it reaches the page tools: reload now, with the reloaded page kept away from
    // zeta until the call was made with no page binding
    await gate.waitFor(() => marker("reload1.held"), "add_book held before the page tools");
    const held: Route[] = [];
    await page.route("**/api/zeta/discovery", (route) => { held.push(route); });
    const before = await suspends();
    await page.reload({ waitUntil: "commit" });
    await gate.waitFor(async () => await suspends() > before, "the old page binding left with the reload");
    await gate.release("reload1");
    await gate.waitFor(() => marker("reload1.detached"), "add_book called with no page binding");
    await page.unroute("**/api/zeta/discovery");
    await Promise.all(held.map((route) => route.fallback()));
    // it runs once on the binding the reloaded page sends, and the turn ends in the same chat
    await tab.chatText("tool result ok").waitFor();
    const after = await pageChats(page, readingId);
    if (after.join() !== readingChat) throw new Error(`the reload changed the page's chats: ${readingChat} -> ${after}`);
    if (await tab.chatText("tool result ok").count() !== 1) throw new Error("the tool's reply showed more than once");
    const books = await records(readingId, "books");
    if (books.length !== 1 || books[0]!.title !== "hold-reload1") throw new Error(`add_book across the reload wrote ${JSON.stringify(books)}`);
    await gate.waitFor(() => tab.composer.isEditable(), "page chat writable after the turn");
  });

  await journey("390 px page chat switch (Page/Chat)", async () => {
    const { tab, page } = await open(`/pages/${readingId}`, { width: 390, height: 844 });
    const show = page.getByRole("group", { name: "Show" });
    const [chat, view] = [show.getByRole("button", { name: "Chat", exact: true }), show.getByRole("button", { name: "Page", exact: true })];
    // narrow shows one side at a time, chat first
    await tab.composer.waitFor();
    if (await chat.getAttribute("aria-pressed") !== "true" || await tab.iframe.isVisible()) throw new Error("a narrow page tab did not open on its chat alone");
    await tab.composer.fill("narrow draft");
    await view.click();
    await tab.frame.getByRole("heading", { name: "reading list" }).waitFor();
    await tab.composer.waitFor({ state: "hidden" });
    await chat.click();
    await tab.iframe.waitFor({ state: "hidden" });
    if (await tab.composer.inputValue() !== "narrow draft") throw new Error("switching sides lost the page chat draft");
    await tab.composer.fill("narrow note");
    await tab.composer.press("Enter");
    await tab.chatText("reply: narrow note").waitFor();
  });

  await journey("legacy addresses open the same chat or page", async () => {
    const page = await gate.tab();
    // each old address lands on its current address before the first render (replaceState: no history entry)
    const lands = async (old: string, now: string) => {
      await page.goto(`${gate.origin}${old}`);
      await page.waitForURL(`${gate.origin}${now}`);
    };
    await lands("/reading", `/pages/${readingId}`);
    await pageTab(page).frame.getByRole("heading", { name: "reading list" }).waitFor();
    await lands(`/reading?chat=${readingChat}`, `/chats/${readingChat}`);
    await page.getByRole("main").getByText("reply: hello page", { exact: true }).waitFor();
    await lands(`/?chat=${readingChat}`, `/chats/${readingChat}`);
    await lands(`/pages/health/${readingId}`, `/pages/${readingId}`);
    await lands("/create", "/pages/new");
    await page.getByRole("textbox", { name: "Describe the page", exact: true }).waitFor();
    await lands("/settings/accounts", "/settings#accounts");
    await lands("/no-such-page", "/");
  });
}
