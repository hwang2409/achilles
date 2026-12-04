import assert from "node:assert/strict";
import { homedir, hostname, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import type { Locator, Page } from "../../apps/web/node_modules/playwright";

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

export async function chatJourneys(gate: Gate, journey: Journey, surfaceCwd: string, secrets: readonly string[]) {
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

  await journey("tool surface live, replay and approvals", async () => {
    const { page } = await fresh();
    await toolSurface(gate, page, surfaceCwd, secrets);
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

async function captureToolSurface(page: Page, phase: string, anchor: Locator, scan: () => Promise<void>) {
  const dir = process.env.SCREENSHOT_DIR;
  if (!dir) return;
  const viewport = page.viewportSize()!;
  const root = page.locator("html");
  const captured = async (name: string) => {
    await anchor.scrollIntoViewIfNeeded();
    assert(await root.evaluate((el) => el.scrollWidth <= el.clientWidth), `page overflows at ${name}`);
    await scan();
    await page.screenshot({ path: join(dir, `tool-surface-${phase}-${name}.png`), animations: "disabled" });
  };
  const theme = async (value: string) => {
    await page.evaluate((theme) => {
      const key = "achilles.settings";
      const newValue = JSON.stringify({ ...JSON.parse(localStorage.getItem(key) ?? "{}"), theme });
      localStorage.setItem(key, newValue);
      // Settings normally gets this event from another tab.
      window.dispatchEvent(new StorageEvent("storage", { key, newValue }));
    }, value);
  };
  for (const palette of ["light", "dark"]) {
    await theme(palette);
    for (const [width, height] of [[320, 720], [390, 844], [1440, 900]] as const) {
      await page.setViewportSize({ width, height });
      await captured(`${palette}-${width}`);
    }
    if (phase === "complete") {
      // Native Chromium visual viewport zoom (pinch), not device scale or CSS zoom.
      const cdp = await page.context().newCDPSession(page);
      try {
        await cdp.send("Emulation.setPageScaleFactor", { pageScaleFactor: 2 });
        assert.equal(await page.evaluate(() => visualViewport?.scale), 2);
        await captured(`${palette}-200pct`);
      } finally {
        await cdp.send("Emulation.setPageScaleFactor", { pageScaleFactor: 1 });
        await cdp.detach();
      }
    }
  }
  await page.setViewportSize(viewport);
}

async function toolSurface(gate: Gate, page: Page, cwd: string, secrets: readonly string[]) {
  let tab = chatTab(page);
  const row = (suffix: string) => page.locator(`[data-kind="tool"][data-id="tool:surface-${suffix}"]`);
  const header = (item: Locator) => item.locator('summary[data-part="tool-header"]');
  const toggleGroups = async () => {
    for (const head of ["read", "bash-0", "search"]) await header(group(head)).click();
  };
  const group = (suffix: string) => page.locator(`[data-kind="tool-group"][data-id="tool:surface-${suffix}"]`);
  const scroll = (end: boolean) => page.locator('[data-part="timeline"]').evaluate((el, end) => {
    const viewport = el.closest('[data-part="timeline-scroll"]');
    if (!viewport) throw new Error("transcript scroll owner missing");
    viewport.scrollTop = end ? viewport.scrollHeight : 0;
  }, end);
  const pending = page.getByRole("status", { name: "Waiting for approval to run read" });
  const privatePaths = [homedir(), process.cwd(), tmpdir()].map((path) => path.toLowerCase());
  const host = hostname();
  const privateNames = new RegExp(`\\b(?:${[userInfo().username, host, host.split(".")[0]!].map(RegExp.escape).join("|")})\\b`, "i");
  const absolute = /(?:^|[\s"'`=(><:[{])(?:[a-z]:[\\/]|\\\\|\/(?!\/))[\w.-]/i;
  const privateData = /(?:\bBearer\s+|\b(?:controller|observer)_token\b|\b(?:10|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d+\.\d+\b|\.ts\.net\b)/i;
  const neutral = new RegExp(`(^|[\\s"'\x60=(><:[{])${RegExp.escape(cwd)}(?=$|[\\s"'\x60),}\\]])`, "g");
  const publicCopy = async (stage: string, cases: [Locator, string?][], allowCwd = false) => {
    for (const [target, expected] of cases) {
      const copy = await target.evaluate((el) => {
        const parts: string[] = [];
        const nodes = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        while (nodes.nextNode()) parts.push(nodes.currentNode.textContent ?? "");
        for (const item of [el, ...el.querySelectorAll("[title], [aria-label]")])
          parts.push(...[item.getAttribute("title"), item.getAttribute("aria-label")].filter((value) => value !== null));
        return parts.join("\n");
      });
      if (expected !== undefined) assert(copy.trim() === expected, `${stage}: expected exact fixture copy (${expected === cwd ? "neutral cwd" : expected})`);
      const rest = allowCwd ? copy.replace(neutral, "$1") : copy;
      assert(!absolute.test(rest) && !privateNames.test(copy) && !privateData.test(copy) &&
        !privatePaths.some((path) => rest.toLowerCase().includes(path)) && !secrets.some((secret) => copy.includes(secret)),
      `${stage}: fixture copy contains private data or an unexpected absolute path`);
    }
  };
  const capture = (phase: string, anchor: Locator) => captureToolSurface(page, phase, anchor, async () => {
    if (phase === "running") await row("running").locator('[data-status="running"]').getByText("Running", { exact: true }).waitFor({ timeout: 500 });
    await publicCopy(`capture ${phase}`, [[page.locator("body")]], true);
  });
  const approvalCopy = pending.locator(".approval-command");
  const mode = page.getByRole("combobox", { name: "Tool access for this chat" });
  const output = Array.from({ length: 80 }, (_, i) => `synthetic output line ${String(i + 1).padStart(2, "0")}${i === 0 ? ` ${"sample ".repeat(30)}` : ""}\n`).join("");
  let webRequested = false;
  await page.route("https://tool-fixture.invalid/**", async (route) => {
    webRequested = true;
    await route.abort();
  });
  await tab.create("synthetic tools", "reply: synthetic tools");
  await mode.selectOption("allow");
  await page.locator('select[data-mode="allow"]:enabled').waitFor();
  await tab.send("surface fixture");
  const live = row("running");
  const liveCwd = live.locator('[data-part="tool-cwd"]');
  await live.locator('[data-status="running"]').getByText("Running", { exact: true }).waitFor();
  await header(live).click();
  await live.getByText("live output started", { exact: true }).first().waitFor();
  assert.equal(await live.getByText("live output finished", { exact: true }).count(), 0);
  await publicCopy("running", [[live], [liveCwd, cwd]], true);
  await capture("running", header(live));
  await tab.stop.waitFor({ state: "detached" });
  await row("running").locator('[data-status="done"]').waitFor();
  if (await live.getAttribute("open") === null) await header(live).click();
  assert.match(await live.locator('[data-part="tool-body"]').innerText(), /live output started\s+live output finished/);
  await publicCopy("finished live bash", [[live], [liveCwd, cwd]], true);
  await header(live).click();
  await tab.composer.focus();
  await scroll(false);

  const checkGroups = async () => {
    for (const [head, count] of [["read", 2], ["bash-0", 3], ["search", 4]] as const) {
      await header(group(head)).waitFor();
      assert.equal(await group(head).locator(".tool-count").textContent(), `Tool calls: ${count}`);
    }
    assert.equal(await page.locator('[data-kind="tool-group"]:not([data-id="tool:surface-precheck-a"])').count(), 3);
    for (const [label, head] of [["Inspecting synthetic sources.", "read"], ["Checking synthetic commands.", "bash-0"], ["Looking up synthetic references.", "search"]] as const) {
      const phase = await tab.text(label).evaluate((el) => Number(el.closest<HTMLElement>("[data-virtual-index]")?.dataset.virtualIndex));
      const index = await group(head).evaluate((el) => Number(el.closest<HTMLElement>("[data-virtual-index]")?.dataset.virtualIndex));
      assert.equal(index, phase + 1, `group must start immediately after ${label}`);
    }
  };
  const toolRows = [
    ["read", "File", "done"], ["edit", "Edit", "done"], ["bash-0", "Terminal", "done"],
    ["bash-1", "Terminal", "failed"], ["bash-unknown", "Terminal", "failed"],
    ["search", "Search", "done"], ["fetch", "Web", "done"], ["mcp", "MCP tool", "done"], ["empty", "MCP tool", "done"],
  ] as const;
  const checkRows = async () => {
    for (const [id, family, status] of toolRows) {
      await row(id).getByRole("img", { name: family, exact: true }).waitFor();
      assert.equal(await row(id).getAttribute("data-state"), status);
      assert.equal((await row(id).locator('[data-part="tool-duration"]').innerText()).trim(), "");
      await publicCopy(status, [[row(id)]]);
    }
    assert.equal(await row("empty").locator("summary, .tool-chevron").count(), 0);
  };
  const checkDiff = async () => {
    const diff = row("edit");
    await diff.locator('[data-change="insert"]').first().waitFor();
    for (const [change, lines] of [["hunk", 2], ["insert", 2], ["delete", 2]] as const) {
      assert.equal(await diff.locator(`[data-change="${change}"]`).count(), lines);
    }
    assert.deepEqual(await diff.locator('[data-change="delete"] [data-part="diff-gutter"]').allTextContents(), ["1", "", "19", ""]);
    assert.deepEqual(await diff.locator('[data-change="insert"] [data-part="diff-gutter"]').allTextContents(), ["", "1", "", "19"]);
    assert.equal(await diff.locator('.evidence-count').innerText(), "+2 -2");
    for (const [id, parent] of [["read", "source"], ["edit", "revised"]]) {
      const chip = row(id).locator('[data-path]');
      assert.equal(await chip.innerText(), `surface.ts · ${parent}/`);
      assert.equal(await chip.getAttribute("title"), `${parent}/surface.ts`);
      assert.equal(await chip.evaluate((el) => el.closest("a")), null);
    }
  };
  await checkGroups();
  await row("bash-1").getByText("synthetic check failed", { exact: false }).first().waitFor();
  await row("bash-unknown").getByText("process ended before an exit status was reported", { exact: false }).first().waitFor();
  assert.equal(await header(row("bash-1")).count(), 0);
  await toggleGroups();
  await checkRows();
  for (const [id, text] of [["read", "synthetic fixture"], ["search", "surface.ts:4:new-a surface.ts:19:new-b"], ["fetch", "synthetic reference response"], ["mcp", "Synthetic record"]] as const) {
    await header(row(id)).click();
    await row(id).locator('[data-part="tool-body"]').getByText(text, { exact: true }).first().waitFor();
    await publicCopy(id, [[row(id)]]);
    await header(row(id)).click();
  }
  assert.equal(await row("bash-unknown").locator('summary, [data-part="tool-exit"]').count(), 0);
  const checkBash = async () => {
    const bash = row("bash-0");
    await bash.getByText("Host truncated the output", { exact: true }).waitFor();
    const expand = bash.getByRole("button", { name: "Show all 80 lines", exact: true });
    const code = bash.locator(".evidence-code");
    assert(await code.evaluate((el) => el.scrollWidth > el.clientWidth), "long code scrolls inside evidence");
    assert(!await code.innerText().then((text) => text.includes("line 80")));
    await expand.press("Space");
    assert.equal(await code.textContent(), output);
    const less = bash.getByRole("button", { name: "Show less", exact: true });
    assert(await less.evaluate((el) => el === document.activeElement));
    await less.press("Enter");
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.evaluate(() => navigator.clipboard.writeText(""));
    await bash.getByRole("button", { name: "Copy output", exact: true }).click();
    await gate.waitFor(async () => await page.evaluate(() => navigator.clipboard.readText()) === output, "exact retained bash clipboard");
    await bash.getByRole("status").getByText("Output copied", { exact: true }).waitFor({ state: "attached" });
  };
  const checkExpandedEvidence = async (stage: string) => {
    // Opening another virtual row can unmount this one before its copy is read.
    for (const [id, exitCode, check] of [["bash-1", 1], ["bash-0", 0, checkBash], ["edit", null, checkDiff]] as const) {
      const tool = row(id);
      await header(tool).click();
      if (exitCode !== null) assert.equal(await tool.locator('[data-part="tool-exit"]').innerText(), `exit ${exitCode}`);
      await check?.();
      await publicCopy(`${stage}: ${id}`, [[tool]]);
    }
  };
  await checkExpandedEvidence("expanded diff and bash evidence");
  await capture("complete", header(row("edit")));
  await tab.composer.focus(); // Fulcrum keeps a focused virtual row mounted.
  await scroll(true);
  await group("read").waitFor({ state: "detached" });
  await row("edit").waitFor({ state: "detached" });
  await row("bash-0").waitFor({ state: "detached" });
  await scroll(false);
  await header(group("read")).waitFor();
  assert.equal(await group("read").getAttribute("open"), "");
  assert.equal(await row("edit").getAttribute("open"), "");
  await checkDiff();
  await checkBash();
  await toggleGroups();

  await mode.selectOption("ask");
  await page.locator('select[data-mode="ask"]:enabled').waitFor();
  await tab.send("surface deny");
  await tab.status.getByText("1 approval", { exact: true }).waitFor();
  await scroll(true);
  await pending.waitFor();
  await header(group("precheck-a")).waitFor();
  assert.equal(await group("precheck-a").getAttribute("open"), null);
  assert.equal(await group("precheck-a").locator(".tool-count").textContent(), "Tool calls: 2");
  assert.equal(await pending.evaluate((el) => el.closest('[data-kind="tool-group"]')), null);
  await pending.getByRole("button", { name: "Allow once", exact: true }).waitFor();
  await publicCopy("deny approval", [[pending], [approvalCopy, "fixture.txt"]]);
  await capture("approval", pending);
  await pending.getByRole("button", { name: "Deny", exact: true }).click();
  await group("precheck-a").getByText("Denied", { exact: true }).waitFor();
  await tab.stop.waitFor({ state: "detached" });
  await tab.send("surface unanswered");
  await pending.waitFor();
  await publicCopy("unanswered approval (same read input)", [[pending], [approvalCopy, "fixture.txt"]]);
  assert.equal(webRequested, false, "the synthetic web tool must never make a request");
  const url = page.url();
  await page.close();
  page = await gate.tab();
  tab = chatTab(page);
  const checkApprovals = async (stage: string) => {
    await row("unanswered").getByText("Not answered", { exact: true }).waitFor();
    assert.equal(await row("unanswered").getAttribute("data-group"), null);
    await group("precheck-a").getByText("Denied", { exact: true }).waitFor();
    assert.equal(await group("precheck-a").locator(".tool-count").textContent(), "Tool calls: 3");
    if (await group("precheck-a").getAttribute("open") === null) await header(group("precheck-a")).click();
    await row("denied").getByText("Denied", { exact: true }).waitFor();
    assert.equal(await page.locator('[data-part="approval"][data-state="pending"]').count(), 0);
    await publicCopy(stage, ["precheck-a", "precheck-b", "denied", "unanswered"].map((id) => [row(id)]));
  };
  await page.goto(url);
  await checkApprovals("reopened history");
  await page.reload();
  await checkApprovals("reloaded history");
  await gate.restartAchilles(page);
  await page.reload();
  await checkApprovals("history after Achilles restart");
  await capture("history", row("unanswered"));
  await scroll(false);
  await checkGroups();
  await toggleGroups();
  await checkRows();
  await header(group("search")).scrollIntoViewIfNeeded();
  const replayedBash = row("running");
  await header(replayedBash).click();
  await publicCopy("finished live bash after reload and restart", [[replayedBash], [replayedBash.locator('[data-part="tool-cwd"]'), cwd]], true);
  await scroll(false);
  await checkExpandedEvidence("expanded diff and bash evidence after reload and restart");
}
