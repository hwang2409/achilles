import type { DeliveryFault, ReloadTrigger, TaskStep } from "./eval-grade";
import type { EvalProtocol } from "./eval-protocol";
import { createFrameRing } from "./gate-diagnostics";

// Drives browser_prompt steps through the real web page: the page is zeta's controller, so its own composer sends the
// prompt, its own approval card takes the decision, and a reload is a real page reload. The harness only watches,
// as a zeta observer, and acts on structured events: the n-th matching event fires the reload, an approval_request
// queues a click. Every page action runs in order on one chain, so a reload queued before a click happens first.

type Frame = { socket: number; direction: "sent" | "received"; value: Record<string, any> };
// the one fault armed for a step's text; `sent` is every send or steer of the text as the page made it (a routed socket's
// frame events show only what reaches zeta); `answer` is zeta's reply the page must not get as it is
type Fault = { kind: DeliveryFault; text: string; fired: boolean; sent: Array<{ method: string; delivery_id: unknown }>; answer?: { id: unknown; outcome?: string } };
type Tab = { page: any; frames: Frame[]; sockets: number; sessionId: string; chat: string; pageId: string; ends: number; onFrame: Set<() => void>; ring: ReturnType<typeof createFrameRing>; fault?: Fault };
type Armed = { step: TaskStep; tab: Tab; count: number; row: Record<string, unknown> };
export type BrowserDriver = ReturnType<typeof createBrowserDriver>;

const READY_MS = 20_000;
// after a faulted send settles, long enough for the page to reconnect and for any send it would make by itself
const QUIET_MS = 4_000;
// zeta's answers a faulted send gets instead of the real one (delivery.py `_duplicate`; -32010 is DELIVERY_ID_EVICTED)
const droppedAnswer = { accepted: false, duplicate: true, status: "dropped" };
const evictedAnswer = (outcome: string) => ({ code: -32010, message: "delivery id already used", data: { outcome } });
const log = (line: string) => process.stderr.write(`eval browser: ${line}\n`);
const toolName = (event: Record<string, any>) => event.data?.tool_call?.name ?? event.tool_call?.name ?? event.data?.name;
const userText = (row: any) => row.role === "user" ? JSON.stringify(row.content ?? "") : "";
// the turn of every text the step sent has ended: each text is in a user row, and a served_turn_end follows the last one
export function stepFinished(history: any[], prior: number, texts: string[]) {
  const ends = history.flatMap((row, index) => row.event === "served_turn_end" ? [index] : []);
  if (ends.length <= prior) return false;
  const sent = texts.map(text => history.findLastIndex(row => userText(row).includes(JSON.stringify(text).slice(1, -1))));
  return sent.every(index => index >= 0) && ends.at(-1)! > Math.max(...sent);
}
// shortcut: compares the answer's longest line with markdown marks and spacing removed against the page text; a reply
// whose longest line is a table or code block may need a better probe if this ever reports a false miss
// marks are deleted, not spaced: `**name**:` renders as `name:`, so a space in its place would never match the page
export const plainText = (text: string) => text.replace(/[*_#`>|[\]()~-]/g, "").replace(/\s+/g, " ").trim().toLowerCase();
export function answerProbe(answer: string) {
  const line = answer.split("\n").map(plainText).sort((a, b) => b.length - a.length)[0] ?? "";
  return line.slice(0, 60).trim();
}

// the page is not ready while a status says it loads, opens, or connects, or while a notice or the status bar names a
// connection problem (`.notice` and `.attention` statuses, Status.tsx); a status hidden from view does not count
const NOT_READY_STATUS = /loading|opening|connecting|waiting for zeta/i;
// polled on an interval, not on animation frames, which a busy or hidden headless page may not run
export function pageSettled(page: any, timeout: number) {
  return page.waitForFunction((pattern: string) => ![...document.querySelectorAll('[role="status"]')].some(status => status.checkVisibility()
    && (new RegExp(pattern, "i").test(status.textContent ?? "") || status.matches(".notice, .attention"))), NOT_READY_STATUS.source, { timeout, polling: 250 });
}

// a page's old route opens it (the app redirects), except "/": that is the Home view now, so the home page opens by id
export const pageAddress = (route: string, pageId: string) => route === "/" ? `/pages/${encodeURIComponent(pageId)}` : route;

export function createBrowserDriver(options: { chromium: any; origin: string; signal: AbortSignal; observer: () => EvalProtocol; failure: () => Error | undefined; faults?: boolean }) {
  let browser: any; let chain: Promise<unknown> = Promise.resolve(); let chainError: unknown;
  const tabs = new Map<string, Tab>(); const bySession = new Map<string, Tab>(); const reloads: Record<string, unknown>[] = []; const deliveryFaults: Record<string, unknown>[] = [];
  const seenRequests = new Set<unknown>(); let armed: Armed | undefined; let wake: () => void = () => {};
  const queue = (action: () => Promise<void>) => { chain = chain.then(action).catch(error => { chainError ??= error; wake(); }); };

  // the chat's or page chat's message box (its label differs) and a settled page
  const box = (tab: Tab) => tab.page.getByRole("form", { name: "Message composer" }).getByRole("textbox");
  const queued = (tab: Tab) => tab.page.getByRole("list", { name: "Submitted messages" }).getByRole("listitem");
  async function ready(tab: Tab) {
    await box(tab).waitFor({ timeout: READY_MS });
    await pageSettled(tab.page, READY_MS);
  }
  // what the page shows instead, for diagnosis
  const shownText = async (tab: Tab) => `the page ${new URL(tab.page.url()).pathname} shows: ${JSON.stringify((await tab.page.locator("body").innerText({ timeout: 2_000 }).catch(() => "")).replace(/\s+/g, " ").slice(-600))}`;
  // types into the page's own composer; a missing composer names what the page shows instead, for diagnosis
  async function type(tab: Tab, text: string) {
    const field = box(tab);
    try { await field.fill(text); } catch (error) {
      throw new Error(`${(error as Error).message.split("\n")[0]}; ${await shownText(tab)}`);
    }
    await field.press("Enter");
  }
  // a new chat has no zeta session until its first message, so the id is read after a send
  const shownSession = (tab: Tab) => tab.page.locator("[data-session-id]").getAttribute("data-session-id", { timeout: READY_MS }) as Promise<string | null>;
  async function open(step: TaskStep, pageId: string, route: string) {
    const existing = tabs.get(step.chat); if (existing) return existing;
    browser ??= await options.chromium.launch({ headless: true, args: ["--remote-debugging-port=9333"] });
    const context = await browser.newContext(); context.setDefaultTimeout(READY_MS);
    const page = await context.newPage(); const tab: Tab = { page, frames: [], sockets: 0, sessionId: "", chat: step.chat, pageId, ends: 0, onFrame: new Set(), ring: createFrameRing(60) };
    // DIAG (do not merge): a CDP session that can pause a busy page and read its stack
    { const cdp = await context.newCDPSession(page); (tab as any).cdp = cdp; await cdp.send("Debugger.enable"); await cdp.send("Runtime.enable");
      page.on("crash", () => log(`DIAG ${step.chat}: page crashed`)); page.on("close", () => log(`DIAG ${step.chat}: page closed`));
      page.on("framenavigated", (frame: any) => { if (frame === page.mainFrame()) log(`DIAG ${step.chat}: navigated to ${frame.url()}`); });
      page.on("pageerror", (error: any) => log(`DIAG ${step.chat}: pageerror ${String(error?.stack ?? error).slice(0, 600)}`)); }
    page.on("websocket", (socket: any) => {
      const id = ++tab.sockets;
      const record = (direction: Frame["direction"]) => (event: { payload: unknown }) => { tab.ring.record(id, direction, String(event.payload)); try { tab.frames.push({ socket: id, direction, value: JSON.parse(String(event.payload)) }); } catch { return; } for (const listener of tab.onFrame) listener(); };
      socket.on("framesent", record("sent")); socket.on("framereceived", record("received"));
    });
    if (options.faults) await page.routeWebSocket(() => true, (socket: any) => routeFaults(tab, socket));
    await page.goto(`${options.origin}${pageAddress(route, pageId)}`, { waitUntil: "domcontentloaded", timeout: READY_MS });
    await ready(tab); tabs.set(step.chat, tab); return tab;
  }
  // the reloaded page's `resume` of this chat and zeta's answer to it, on the page's newest socket
  function resumeAnswer(tab: Tab, after: number) {
    const frames = tab.frames.slice(after);
    const request = frames.find(frame => frame.direction === "sent" && frame.value.method === "resume" && frame.value.params?.session_id === tab.sessionId);
    return request && frames.find(frame => frame.socket === request.socket && frame.direction === "received" && frame.value.id === request.value.id && (frame.value.result || frame.value.error));
  }
  async function reload(step: TaskStep, tab: Tab, row: Record<string, unknown>) {
    const before = tab.frames.length; const ends = tab.ends; row.fired = true; row.session_before = tab.sessionId; log(`${step.id}: reload at ${JSON.stringify(step.reload)}`);
    await tab.page.reload({ waitUntil: "domcontentloaded", timeout: READY_MS });
    await ready(tab); row.session_after = await shownSession(tab);
    const answer = await waitFrame(tab, () => resumeAnswer(tab, before));
    row.attached = answer?.value.result?.attached ?? null; if (answer?.value.error) row.resume_error = answer.value.error;
    // zeta answers a plain resume (no `attached`) only when no turn runs, so the turn ended before the page came back
    row.turn_ended_before_attach = tab.ends > ends || Boolean(answer?.value.result && !answer.value.result.attached);
    if (step.follow_up) {
      await type(tab, step.follow_up); row.follow_up_sent = true;
    }
    if (step.new_chat) await newChat(tab, step.new_chat, row);
  }
  // the reloaded page took over the running chat; the user opens a new chat and sends text written for that new chat.
  // records every send or steer of that text and whether the page still shows it, then goes back to the running chat
  // the way a user would (its row in the sidebar), so the turn's approvals can still be answered on its card
  async function newChat(tab: Tab, text: string, row: Record<string, unknown>) {
    const before = tab.frames.length;
    await tab.page.getByRole("navigation", { name: "Workspace shortcuts" }).getByRole("link", { name: "New chat", exact: true }).click();
    await tab.page.waitForURL((url: URL) => url.pathname === "/chats/new", { timeout: READY_MS });
    await box(tab).waitFor({ timeout: READY_MS }); await type(tab, text); row.new_chat_typed = true;
    // the page answers an Enter at once: a send, a steer, or a failed row; zeta answers a request within this wait
    await tab.page.waitForTimeout(2_000);
    // read when the record is graded, so a send of the text that comes later (at the turn's end) counts too
    Object.defineProperty(row, "new_chat_sent", { enumerable: true, get: () => tab.frames.slice(before).filter(frame => frame.direction === "sent" && ["send", "steer"].includes(frame.value.method) && frame.value.params?.text === text).map(frame => ({ method: frame.value.method, session_id: frame.value.params.session_id })) });
    row.new_chat_visible = await queued(tab).filter({ hasText: text }).count() > 0 || (await box(tab).inputValue()).includes(text);
    // back would show the home page's newest chat, which may be the new one: open the running chat from the sidebar
    const group = tab.page.locator('button[aria-controls="sidebar-chat"]');
    if (await group.getAttribute("aria-expanded") === "false") await group.click();
    await tab.page.getByRole("list", { name: "Chats" }).locator(`a[href="/chats/${encodeURIComponent(tab.sessionId)}"]`).click(); await ready(tab);
  }
  // the page's socket to zeta, passed through as is, except for the first send or steer of the armed fault's text
  function routeFaults(tab: Tab, socket: any) {
    const server = socket.connectToServer();
    const close = () => { socket.close(); server.close(); };
    const reply = (id: unknown, body: Record<string, unknown>) => socket.send(JSON.stringify({ jsonrpc: "2.0", id, ...body }));
    socket.onMessage((message: string) => {
      const fault = tab.fault; let frame: any; try { frame = JSON.parse(String(message)); } catch {}
      if (!fault || !["send", "steer"].includes(frame?.method) || frame.params?.text !== fault.text) return server.send(message);
      fault.sent.push({ method: frame.method, delivery_id: frame.params.delivery_id });
      if (fault.fired) return server.send(message);
      fault.fired = true; log(`fault ${fault.kind} on ${frame.method}`);
      if (fault.kind === "dropped") return reply(frame.id, { result: droppedAnswer });
      if (fault.kind === "evicted_unknown") return reply(frame.id, { error: evictedAnswer("unknown") });
      if (fault.kind === "closed_before_send") return close();
      // zeta takes it; its answer is replaced by -32010 with the outcome, or the socket closes before the answer
      fault.answer = { id: frame.id, ...(fault.kind === "closed_after_send" ? {} : { outcome: fault.kind === "evicted_queued" ? "queued" : "delivered" }) };
      server.send(message);
    });
    server.onMessage((message: string) => {
      const answer = tab.fault?.answer; let frame: any; if (answer) try { frame = JSON.parse(String(message)); } catch {}
      if (!answer || frame?.id !== answer.id || !("result" in frame || "error" in frame)) return socket.send(message);
      tab.fault!.answer = undefined;
      return answer.outcome ? reply(answer.id, { error: evictedAnswer(answer.outcome) }) : close();
    });
  }
  // what a faulted step leaves: every send of its text, and its row on the page if one is shown; a failed row is
  // then cancelled, so the next step's send can go out
  async function recordFault(step: TaskStep, tab: Tab) {
    const fault = tab.fault!; tab.fault = undefined;
    const row = queued(tab).filter({ hasText: fault.text }).first();
    // a failed row's error, or a maybe-sent row's hint: read it only when it is there, without waiting for it
    const why = row.locator(".q-why");
    const shown = await row.count() ? { label: await row.locator(".q-label").innerText(), error: await why.count() ? await why.innerText() : null } : null;
    deliveryFaults.push({ step: step.id, page_id: tab.pageId, chat: step.chat, fault: fault.kind, text: fault.text, fired: fault.fired, sent: fault.sent, shown });
    if (shown) await row.getByRole("button", { name: /^Cancel message: / }).click();
  }
  // the faulted send settles, the quiet wait shows any resend, then its row is recorded. a call such as count() has no
  // timeout, so a page whose script stops answering would hold the run: fail with whether it still runs a script instead
  async function settleFault(step: TaskStep, tab: Tab) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => { timer = setTimeout(async () => {
      await diagnose(tab);
      const alive = await Promise.race([tab.page.evaluate(() => true).catch(() => false), Bun.sleep(2_000).then(() => false)]);
      reject(new Error(`${step.id}: the page did not settle after the ${tab.fault?.kind ?? "delivery"} fault in ${(2 * READY_MS + QUIET_MS) / 1000} s; it ${alive ? "still runs" : "no longer runs"} a script`));
    }, 2 * READY_MS + QUIET_MS); });
    try { await Promise.race([(async () => { await ready(tab); await tab.page.waitForTimeout(QUIET_MS); await recordFault(step, tab); })(), late]); }
    finally { clearTimeout(timer); }
  }
  // DIAG (do not merge): the hung page's stack, the locals of its top frames, and its last socket frames
  async function diagnose(tab: Tab) {
    const cdp = (tab as any).cdp;
    const short = (value: any) => value?.type === "object" ? `${value.className ?? value.subtype ?? "object"}:${String(value.description ?? "").slice(0, 160)}` : JSON.stringify(value?.value ?? value?.description ?? value?.type)?.slice(0, 200);
    try {
      const paused = new Promise<any>((resolve) => cdp.once("Debugger.paused", resolve));
      await Promise.race([cdp.send("Debugger.pause"), Bun.sleep(5_000)]);
      const event = await Promise.race([paused, Bun.sleep(5_000).then(() => null)]);
      if (!event) log("DIAG: Debugger.paused did not come in 5 s");
      else {
        log(`DIAG stack: ${JSON.stringify(event.callFrames.slice(0, 40).map((frame: any) => `${frame.functionName || "(anon)"} ${frame.url.split("/").pop()}:${frame.location.lineNumber + 1}:${frame.location.columnNumber + 1}`))}`);
        for (const frame of event.callFrames.slice(0, 3)) {
          for (const scope of frame.scopeChain.filter((scope: any) => scope.type === "local" || scope.type === "closure" || scope.type === "block").slice(0, 3)) {
            const { result } = await Promise.race([cdp.send("Runtime.getProperties", { objectId: scope.object.objectId, ownProperties: true }), Bun.sleep(3_000).then(() => ({ result: [] }))]) as any;
            log(`DIAG locals ${frame.functionName || "(anon)"} ${scope.type}: ${JSON.stringify(Object.fromEntries(result.slice(0, 40).map((property: any) => [property.name, short(property.value)])))}`);
          }
        }
        await cdp.send("Debugger.resume").catch(() => undefined);
      }
    } catch (error) { log(`DIAG pause failed: ${error}`); }
    const evaluated = await Promise.race([tab.page.evaluate(() => true).then(() => "answered", (error: any) => `rejected: ${String(error?.message ?? error).split("\n")[0]}`), Bun.sleep(2_000).then(() => "no answer in 2 s")]);
    // a second CDP channel that bypasses playwright's pipe: if the page answers here, the page is alive and the pipe is stuck
    try {
      const targets = await (await fetch("http://127.0.0.1:9333/json", { signal: AbortSignal.timeout(5_000) })).json() as any[];
      log(`DIAG port targets: ${JSON.stringify(targets.map((t) => [t.type, t.url]))}`);
      const target = targets.find((t) => t.type === "page" && t.url.includes("127.0.0.1") && !t.url.includes(":9333"));
      if (target) {
        const answer = await new Promise<string>((resolve) => {
          const ws = new WebSocket(target.webSocketDebuggerUrl); const done = (text: string) => { clearTimeout(timer); try { ws.close(); } catch {} resolve(text); };
          const timer = setTimeout(() => done("no answer in 5 s"), 5_000);
          ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression: "JSON.stringify({ href: location.href, ready: document.readyState, status: [...document.querySelectorAll('[role=status]')].map((s) => s.textContent).slice(0, 8), queued: document.querySelectorAll('[data-failed]').length })", returnByValue: true } }));
          ws.onmessage = (event) => done(String(event.data).slice(0, 2_000)); ws.onerror = () => done("socket error");
        });
        log(`DIAG port evaluate: ${answer}`);
      }
    } catch (error) { log(`DIAG port failed: ${error}`); }
    log(`DIAG playwright newPage: ${await Promise.race([(async () => { const other = await browser.newContext(); const page = await other.newPage(); const value = await page.evaluate(() => 1 + 1); await other.close(); return `ok ${value}`; })().catch((error: any) => `failed ${String(error).split("\n")[0]}`), Bun.sleep(8_000).then(() => "no answer in 8 s")])}`);
    // a renderer that ignores Debugger.pause is not in interruptible JS: show each chrome process's CPU and its threads' native stacks
    const sh = (command: string) => { const out = Bun.spawnSync(["bash", "-c", command]); return (out.stdout.toString() + out.stderr.toString()).slice(0, 12_000); };
    log(`DIAG ps: ${sh("ps -eo pid,ppid,pcpu,stat,etime,args --sort=-pcpu | grep -E 'chrom|headless' | grep -v grep | cut -c1-220 | head -12")}`);
    await Bun.sleep(1_000);
    log(`DIAG ps again: ${sh("ps -eo pid,pcpu,stat,cputime,args --sort=-pcpu | grep -E 'chrom|headless' | grep -v grep | cut -c1-160 | head -6")}`);
    const renderer = sh("ps -eo pid,pcpu,args --sort=-pcpu | grep -- '--type=renderer' | grep -v grep | head -1 | awk '{print $1}'").trim();
    if (renderer) log(`DIAG renderer ${renderer} threads: ${sh(`ps -L -o tid,pcpu,stat,wchan:32,comm -p ${renderer}`)}`);
    if (renderer) log(`DIAG renderer ${renderer} gdb: ${sh(`timeout 60 sudo gdb -p ${renderer} -batch -ex 'thread apply 1 bt 40' -ex 'info threads' 2>&1 | grep -vE '^\\[New LWP|^warning' | head -120`)}`);
    log(`DIAG evaluate: ${evaluated}; closed ${tab.page.isClosed()}`);
    log(`DIAG last frames: ${JSON.stringify(tab.frames.slice(-50).map(({ socket, direction, value }) => [socket, direction, value.method ?? (value.id !== undefined ? "reply" : undefined), value.id, value.event ?? value.params?.event ?? value.params?.type, value.error?.code, value.error?.data?.outcome, value.params?.delivery_id ?? value.result?.delivery_id]))}`);
  }
  // a frame the page already has, or the first matching one it receives before the ready deadline
  function waitFrame(tab: Tab, find: () => Frame | undefined) {
    return new Promise<Frame | undefined>(resolve => {
      const done = () => { const found = find(); if (!found) return; finish(found); };
      const finish = (found: Frame | undefined) => { clearTimeout(timer); tab.onFrame.delete(done); resolve(found); };
      const timer = setTimeout(() => finish(undefined), READY_MS); tab.onFrame.add(done); done();
    });
  }

  return {
    reloads,
    deliveryFaults,
    // the page's last websocket frames per chat, as safe summaries (method, event, ids, error codes), for diagnosis
    frames: () => Object.fromEntries([...tabs].map(([chat, tab]) => [chat, tab.ring.snapshot()])),
    sessionOf: (chat: string) => tabs.get(chat)?.sessionId,
    // fed every observer event, before the harness answers approvals
    onEvent(event: Record<string, any>) {
      const tab = bySession.get(event.session_id);
      // zeta announces a pending approval again when the reloaded page attaches; count each request once
      if (event.event === "approval_request" && seenRequests.has(event.request_id ?? event.data?.request_id)) return;
      if (event.event === "approval_request") seenRequests.add(event.request_id ?? event.data?.request_id);
      if (armed && tab === armed.tab && event.event === armed.step.reload!.on && (!armed.step.reload!.tool || toolName(event) === armed.step.reload!.tool) && ++armed.count === (armed.step.reload!.nth ?? 1)) { const { step, row } = armed; armed = undefined; queue(() => reload(step, tab, row)); }
      if (tab && event.event === "served_turn_end") tab.ends++;
      if (tab && ["served_turn_end", "turn_end", "turn_aborted", "agent_end", "error"].includes(event.event)) wake();
    },
    decide(sessionId: string, requestId: string, decision: "approve" | "deny") {
      const tab = bySession.get(sessionId); if (!tab) return;
      queue(async () => {
        const card = tab.page.getByRole("status", { name: /^Waiting for approval to run / }).first();
        try { await card.getByRole("button", { name: decision === "approve" ? "Allow once" : "Deny", exact: true }).click({ timeout: READY_MS }); }
        catch (error) { throw new Error(`approval card for request ${requestId} did not show on the page: ${(error as Error).message.split("\n")[0]}; ${await shownText(tab)}`); }
      });
    },
    wake: () => wake(),
    // `register` names the page's chat before the observer joins it, so its approval requests find their chat
    async prompt(step: TaskStep, pageId: string, route: string, register: (sessionId: string) => void, replay: (event: Record<string, unknown>) => void) {
      const tab = await open(step, pageId, route); const observer = options.observer(); log(`${step.id}: sending the prompt through the page`);
      const prior = tab.sessionId ? (await observer.sessionHistory(tab.sessionId)).filter((row: any) => row.event === "served_turn_end").length : 0;
      if (step.reload) {
        const trigger: ReloadTrigger = step.reload; const row: Record<string, unknown> = { step: step.id, page_id: pageId, chat_id: step.chat, trigger, fired: false };
        reloads.push(row); armed = { step, tab, count: 0, row };
      }
      const fault = step.delivery_fault;
      if (fault) tab.fault = { kind: fault, text: step.prompt!, fired: false, sent: [] };
      await type(tab, step.prompt!);
      // zeta never got the text, so no turn starts: the page settles on a failed row; the quiet wait shows any resend
      if (fault === "evicted_unknown" || fault === "closed_before_send") {
        await queued(tab).and(tab.page.locator("[data-failed]")).filter({ hasText: step.prompt! }).first().waitFor({ timeout: READY_MS });
        await settleFault(step, tab); log(`${step.id}: settled with no turn`);
        return { sessionId: tab.sessionId, prior, history: await observer.sessionHistory(tab.sessionId), check: async () => {} };
      }
      const aborted = new Promise<never>((_, reject) => options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true })); aborted.catch(() => undefined);
      // a new chat has its zeta session only once the page sends; the observer joins it then
      // shortcut: an event between the send and the join is not seen live; a model reply takes far longer than the join.
      // an approval request in that gap (a scripted model asks at once) is still pending, so it is replayed from the join
      if (!tab.sessionId) {
        const shown = await shownSession(tab); if (!shown) throw new Error(`browser page ${route} shows no chat after the first message`);
        tab.sessionId = shown; bySession.set(shown, tab); register(shown);
        const joined = await observer.subscribe(shown) as { status?: { pending_approvals?: Array<Record<string, unknown>> } };
        for (const request of joined?.status?.pending_approvals ?? []) replay({ event: "approval_request", session_id: shown, ...request });
      }
      const texts = [step.prompt!]; let history: any[] = [];
      for (;;) {
        const woken = new Promise<void>(resolve => { wake = resolve; });
        options.signal.throwIfAborted(); const failure = options.failure(); if (failure) throw failure; if (chainError) throw chainError;
        await chain;
        const row = reloads.find(item => item.step === step.id);
        if (row?.follow_up_sent && !texts.includes(step.follow_up!)) texts.push(step.follow_up!);
        history = await observer.sessionHistory(tab.sessionId);
        const status = await observer.status();
        if (stepFinished(history, prior, texts) && !(row?.fired && step.follow_up && !row.follow_up_sent) && (status.state === "idle" || status.session?.session_id !== tab.sessionId)) break;
        // shortcut: after the page's socket to zeta closes and reconnects, the observer saw no more events of the chat in
        // 2 of 2 local runs, so the history is also read once a second; find why if a task needs live events after one
        await Promise.race([woken, aborted, Bun.sleep(1_000)]);
      }
      armed = undefined; await chain; if (chainError) throw chainError; log(`${step.id}: turn ended`);
      if (fault) { await settleFault(step, tab); log(`${step.id}: fault recorded`); }
      const row = reloads.find(item => item.step === step.id);
      return { sessionId: tab.sessionId, prior, history, check: async (answer: string | undefined) => {
        if (!row?.fired) return;
        const probe = answer ? answerProbe(answer) : "";
        // the page side repeats plainText: a function passed to the page cannot close over this module
        row.answer_visible = Boolean(probe) && await tab.page.waitForFunction((needle: string) => (document.querySelector('[aria-label="transcript"]') as HTMLElement | null)?.innerText.replace(/[*_#`>|[\]()~-]/g, "").replace(/\s+/g, " ").toLowerCase().includes(needle), probe, { timeout: 10_000 }).then(() => true, () => false);
      } };
    },
    // a turn-cap or failure stop: press the page's own stop button, so nothing keeps running for the page
    async stop() { for (const tab of tabs.values()) await tab.page.getByRole("button", { name: "Stop the running turn", exact: true }).click({ timeout: 2_000 }).catch(() => undefined); },
    // a browser that does not close in time is killed with its process, so a stuck page never holds the run
    async close() {
      const closing = browser; browser = undefined; if (!closing) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const closed = await Promise.race([closing.close().then(() => true), new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), READY_MS); })]).finally(() => clearTimeout(timer));
      if (!closed) closing.process?.()?.kill("SIGKILL");
    },
  };
}
