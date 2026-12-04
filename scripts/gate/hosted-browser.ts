import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { chromium, type Page } from "../../apps/web/node_modules/playwright";
import { chatTab } from "./chat";

const [origin, fixed, maxCaptureBytes] = process.argv.slice(2);
const url = `${origin}/chats/${fixed}`;
const captures: string[] = [];
let stage = "launch";
const browser = await chromium.launch({ headless: true });
try {
  const errors: string[] = [];
  const watch = async () => {
    const page = await browser.newPage({ ignoreHTTPSErrors: true });
    page.setDefaultTimeout(8_000);
    const sockets: Array<{ sent: any[]; received: any[] }> = [];
    page.on("request", (request) => {
      captures.push(request.url(), request.postData() ?? "");
      const target = new URL(request.url());
      if (target.origin !== origin || target.pathname === "/api/zeta/discovery") errors.push("unexpected browser request");
    });
    page.on("console", (message) => captures.push(message.text()));
    page.on("pageerror", (error) => { captures.push(error.message); errors.push("page error"); });
    page.on("websocket", (socket) => {
      const wire = { sent: [] as any[], received: [] as any[] };
      sockets.push(wire);
      captures.push(socket.url());
      if (socket.url() !== origin.replace(/^http/, "ws") + "/api/zeta/socket") errors.push("unexpected websocket URL");
      for (const [name, frames] of [["framesent", wire.sent], ["framereceived", wire.received]] as const)
        socket.on(name, ({ payload }) => { captures.push(String(payload)); frames.push(JSON.parse(String(payload))); });
    });
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Network.enable");
    cdp.on("Network.webSocketWillSendHandshakeRequest", ({ request }) => {
      captures.push(JSON.stringify(request.headers));
      if (Object.keys(request.headers).some((key) => key.toLowerCase() === "sec-websocket-protocol")) errors.push("websocket subprotocol");
    });
    return { page, tab: chatTab(page), sockets };
  };
  const snapshot = async (page: Page) => {
    assert.equal(await page.locator('meta[name="achilles-zeta"]').count(), 0);
    captures.push(await page.content(), await page.evaluate(() => JSON.stringify([localStorage, sessionStorage])));
  };
  const checkFixed = ({ sent, received }: Awaited<ReturnType<typeof watch>>["sockets"][number]) => {
    const hello = sent.find((frame) => frame.method === "hello");
    assert(!hello.params.session_id);
    for (const feature of ["multi_controller", "session_replay_seq", "shared_session_interaction"])
      assert(hello.params.features.includes(feature));
    const joined = sent.filter((frame) => frame.method === "session_interaction_join");
    assert(joined.length && joined.every((frame) => frame.params.session_id === fixed));
    assert.deepEqual(received.find((frame) => frame.id === joined[0].id)?.result?.interaction, { session_id: fixed, role: "participant" });
    assert(!sent.some((frame) => ["resume", "new_session", "session_history_and_subscribe", "set_settings"].includes(frame.method)));
  };
  const a = await watch();
  const b = await watch();
  const modeSelector = 'select[aria-label="Tool access for this chat"]';
  const modeOf = (page: Page) => page.getByRole("combobox", { name: "Tool access for this chat" });
  const waitForMode = (page: Page, mode: "ask" | "allow") => page.waitForFunction(
    ([selector, expected]) => document.querySelector<HTMLSelectElement>(`${selector}:enabled`)?.value === expected,
    [modeSelector, mode],
  );
  const confirmedAllow = async ({ page, sockets }: typeof a) => {
    await waitForMode(page, "allow");
    const wire = sockets.at(-1)!;
    checkFixed(wire);
    const read = wire.sent.find((frame) => frame.method === "session_settings");
    assert.deepEqual(read?.params, { session_id: fixed });
    const confirmed = wire.received.find((frame) => frame.id === read.id)?.result;
    assert.equal(confirmed?.approval_mode, "allow");
    assert(typeof confirmed.model === "string" && confirmed.model.length);
    await snapshot(page);
    return confirmed.model as string;
  };
  stage = "two participants";
  const models = await Promise.all([a, b].map(async (tab) => {
    await tab.page.goto(url);
    await tab.tab.composer.waitFor();
    await tab.page.getByRole("link", { name: "Hosted agent", exact: true }).first().waitFor();
    return confirmedAllow(tab);
  }));
  stage = "fixed chat: both tabs receive Ask then Allow";
  const wires = [a.sockets.at(-1)!, b.sockets.at(-1)!] as const;
  assert.equal(models[0], models[1]);
  const switchMode = async (tab: typeof a, approval_mode: "ask" | "allow") => {
    await modeOf(tab.page).selectOption(approval_mode);
    await Promise.all([a, b].map(({ page }) => waitForMode(page, approval_mode)));
    assert.equal(a.sockets.at(-1), wires[0]);
    assert.equal(b.sockets.at(-1), wires[1]);
  };
  await switchMode(a, "ask");
  await switchMode(b, "allow");
  for (const [wire, approval_mode] of [[wires[0], "ask"], [wires[1], "allow"]] as const) {
    assert.deepEqual(wire.sent.filter((frame) => frame.method === "set_settings").map((frame) => frame.params), [
      { session_id: fixed, approval_mode },
    ]);
    assert.deepEqual(wire.received.filter((frame) => frame.params?.event === "session_settings_changed").map(({ jsonrpc, method, params: { event, session_id, data } }) => ({ jsonrpc, method, params: { event, session_id, data } })), ["ask", "allow"].map((mode) => ({
      jsonrpc: "2.0", method: "event", params: {
        event: "session_settings_changed", session_id: fixed,
        data: { model: models[0], approval_mode: mode },
      },
    })));
  }
  stage = "fixed chat: reload retains Allow, then restore Ask";
  await b.page.reload();
  assert.equal(await confirmedAllow(b), models[0]);
  const rejoined = b.sockets.at(-1)!;
  assert.notEqual(rejoined, wires[1]);
  await modeOf(b.page).selectOption("ask");
  await Promise.all([a, b].map(({ page }) => waitForMode(page, "ask")));
  assert.deepEqual(rejoined.sent.filter((frame) => frame.method === "set_settings").map((frame) => frame.params), [
    { session_id: fixed, approval_mode: "ask" },
  ]);
  stage = "approval";
  await a.tab.send("synthetic approval");
  const pending = (page: Page) => page.getByRole("status", { name: "Waiting for approval to run bash" });
  stage = "approval requested in second tab";
  await pending(b.page).waitFor();
  stage = "one-shot approval";
  assert.equal(await pending(a.page).getByRole("button", { name: "Allow for this chat", exact: true }).count(), 0);
  await pending(a.page).getByText(/without an OS sandbox/).waitFor();
  await pending(a.page).getByRole("button", { name: "Allow once", exact: true }).click();
  stage = "approved reply in second tab";
  await b.tab.text("approved synthetic turn").waitFor();
  stage = "deny";
  await a.tab.send("synthetic denial");
  await pending(b.page).getByRole("button", { name: "Deny", exact: true }).click();
  await a.tab.text("denied synthetic turn").waitFor();
  await b.page.close();
  stage = "steer and stop";
  await a.tab.send("synthetic hold");
  await a.page.getByRole("button", { name: "Steer the running turn" }).waitFor();
  const held = await a.page.evaluate(async () => {
    const response = await fetch("/ready");
    return { status: response.status, body: await response.json() };
  });
  assert.equal(held.status, 200);
  assert.equal(held.body.fixed_session, "attached");
  await a.tab.send("synthetic steer");
  await a.tab.stop.click();
  await a.tab.stop.waitFor({ state: "detached" });
  const wire = a.sockets.at(-1)!;
  for (const method of ["send", "approve", "steer", "abort"])
    assert(wire.sent.some((frame) => frame.method === method));
  assert.equal(wire.sent.filter((frame) => frame.method === "session_interaction_join").length, 1);
  assert.equal(await a.page.getByText("session_settings_changed", { exact: true }).count(), 0);
  stage = "ordinary chat create, send and reply";
  const ordinary = await a.tab.create("synthetic ordinary", "ordinary synthetic reply").finally(() => {
    const { sent, received } = a.sockets.at(-1)!;
    const create = sent.find((frame) => frame.method === "new_session" && frame.params.mcp_bindings?.[0]?.headers?.Authorization);
    stage = "ordinary chat: bound new_session must succeed";
    assert(create && received.find((reply) => reply.id === create.id)?.result?.session?.session_id);
    stage = "ordinary chat: default approval is allow without set_settings";
    const settings = sent.find((frame) => frame.method === "session_settings");
    assert(settings && received.find((reply) => reply.id === settings.id)?.result?.approval_mode === "allow");
    assert(!sent.some((frame) => frame.method === "set_settings"));
    stage = "ordinary chat create, send and reply";
  });
  assert.notEqual(ordinary, fixed);
  const ordinaryWire = a.sockets.at(-1)!;
  assert.notEqual(ordinaryWire, wire);
  stage = "ordinary chat: change tool access";
  const mode = modeOf(a.page);
  await mode.selectOption("ask");
  await a.page.waitForFunction(() => document.querySelector<HTMLSelectElement>('select[aria-label="Tool access for this chat"]:enabled')?.value === "ask");
  assert(ordinaryWire.sent.some((frame) => frame.method === "set_settings" && frame.params.approval_mode === "ask"));
  stage = "page chat";
  const pageChat = await watch();
  await pageChat.page.goto(`${origin}/pages/synthetic-page`);
  const pane = pageChat.page.getByRole("complementary", { name: "Page chat" });
  const pageComposer = pane.getByRole("textbox", { name: "Change this page", exact: true });
  await pageComposer.fill("synthetic page message");
  await pageComposer.press("Enter");
  await pane.getByText("page synthetic reply", { exact: true }).waitFor();
  const pageWire = pageChat.sockets.at(-1)!;
  const binding = (socket: typeof wire) => socket.sent.find((frame) => frame.method === "new_session" && frame.params.mcp_bindings)?.params.mcp_bindings[0]?.headers?.Authorization;
  assert(binding(pageWire) && binding(pageWire) !== binding(ordinaryWire));
  assert(!pageWire.sent.some((frame) => frame.method === "session_interaction_join"));
  await snapshot(pageChat.page);
  await pageChat.page.close();
  await a.page.getByRole("link", { name: "Hosted agent", exact: true }).first().click();
  await a.tab.text("approved synthetic turn").waitFor();
  checkFixed(a.sockets.at(-1)!);
  stage = "reload";
  await a.page.reload();
  await a.tab.text("denied synthetic turn").waitFor();
  checkFixed(a.sockets.at(-1)!);
  await snapshot(a.page);
  stage = "hosted Settings: save Ask first";
  await a.page.goto(`${origin}/settings#model`);
  const saved = a.page.getByRole("combobox", { name: "Saved default tool access" });
  await saved.waitFor();
  assert.equal(await saved.inputValue(), "allow");
  await saved.selectOption("ask");
  await a.page.getByText("New chats use Ask first now.", { exact: false }).waitFor();
  await a.page.reload();
  await saved.waitFor();
  assert.equal(await saved.inputValue(), "ask");
  stage = "account catalog";
  await a.page.goto(`${origin}/settings#accounts`);
  await a.page.waitForFunction(() => document.querySelector("#accounts-title") !== null);
  const accepted = (method: string) => a.sockets.some(({ sent, received }) => sent.some((frame) => frame.method === method && received.some((reply) => reply.id === frame.id && "result" in reply)));
  const accountDeadline = Date.now() + 5_000;
  while (!accepted("account_list") && Date.now() < accountDeadline) await new Promise(resolve => setTimeout(resolve, 25));
  assert(accepted("account_list"));
  await snapshot(a.page);
  assert.equal(errors.length, 0);
  stage = "capture transport probe";
  await a.page.evaluate(() => {
    console.log("synthetic console capture");
    console.log(String.fromCharCode(...Array.from({ length: 32 }, (_, i) => i)) + "\u{1f642}" + "x".repeat(1024 * 1024) + "end");
  });
} catch {
  throw new Error(`hosted browser journey failed at ${stage}`);
} finally {
  await browser.close();
}

const data = Buffer.from(JSON.stringify(captures), "utf8");
if (!(data.length <= Number(maxCaptureBytes))) throw new Error("hosted browser journey failed at capture size check");
// fd 0 is the Python parent's private capture file, not a pathname from the browser.
writeFileSync(0, data);
