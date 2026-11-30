import { join } from "node:path";
import type { Browser, Page } from "../apps/web/node_modules/playwright";
import { sessionOwned } from "../apps/web/src/chat/continuation";
import { connectEvalProtocol } from "./eval-protocol";
import { closeAfter } from "./gate-diagnostics";

export const graceArtifacts = ["grace-continue-1440.png", "grace-continue-390.png"];
type Frame = { id?: unknown; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown>; error?: unknown };

type Seen = { at: number; frame: Frame };

// every json frame the page's sockets send and receive, with the time it was seen
function record(page: Page) {
  const seen: Seen[] = [];
  page.on("websocket", (socket) => {
    const add = ({ payload }: { payload: string | Buffer }) => { try { seen.push({ at: performance.now(), frame: JSON.parse(String(payload)) }); } catch { /* not json */ } };
    socket.on("framesent", add);
    socket.on("framereceived", add);
  });
  return seen;
}

async function until(check: () => boolean | Promise<boolean>, timeout: number) {
  for (const end = performance.now() + timeout; performance.now() < end; await Bun.sleep(100)) if (await check()) return true;
  return check();
}

// a controller tab opens a chat and closes; within zeta's 90 s idle reconnect grace the sessions view marks the row
// resident, keeps "continue in chat" enabled with no "another zeta process" notice, and continue reclaims the session.
export async function gateGraceContinue(browser: Browser, origin: string, serve: { url: string; controller_token: string }, screenshots?: string) {
  const wait = { timeout: 20_000 };
  const a = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const field = a.getByRole("textbox", { name: "message", exact: true });
  const sent = record(a);
  let id: string | null = null;
  try {
    await a.goto(`${origin}/#new-chat`);
    await field.fill("grace message", wait);
    await field.press("Enter", wait);
    await a.getByText("you said: grace message", { exact: true }).waitFor(wait);
    id = await a.locator(".chat-header [data-session-id]").getAttribute("data-session-id", wait);
    // the reply text reaches the page before zeta's turn task ends. a close in that window takes zeta's turn grace,
    // which retires the session when the turn ends instead of keeping the 90 s idle grace (zeta race,
    // ~/.zeta/scratch/lanes/rca-grace-gate.md). wait until serve's status says idle (the turn task is done), read by an
    // observer that takes no controller slot, so this step closes an idle session; once zeta fixes the race, add a
    // deliberate mid-turn close here. agent_end comes first and only names the failure earlier.
    const ended = () => sent.some(({ frame }) => frame.method === "event" && frame.params?.event === "agent_end" && frame.params.session_id === id);
    if (!id || !await until(ended, 20_000)) throw new Error(`grace: serve sent no agent_end for ${id} on the tab's socket in 20 s; events seen: ${JSON.stringify(sent.filter(({ frame }) => frame.method === "event").map(({ frame }) => [frame.params?.event, frame.params?.session_id]))}`);
    const observer = await connectEvalProtocol(serve, undefined, { role: "observer" });
    const session = id;
    await closeAfter("grace: observer", async () => {
      await observer.subscribe(session);
      let last: { state?: unknown } | undefined;
      if (!await until(async () => (last = await observer.status()).state === "idle", 20_000)) throw new Error(`grace: serve still reports the turn running 20 s after agent_end: ${JSON.stringify(last)}`);
    }, () => observer.close());
  } finally {
    await a.close();
  }
  if (!id) throw new Error("grace: the closed tab's chat has no session id");
  const closedAt = performance.now();
  const tab = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  tab.setDefaultTimeout(20_000);
  const seen = record(tab);
  try {
    await tab.goto(`${origin}/sessions/${id}`);
    // serve's fact, not the button: an idle stored session also has "continue in chat" enabled. the page lists on load and
    // every 30 s, so press "Refresh now" about once a second until a list_sessions row marks the session in use and resident.
    const rows = () => seen.flatMap(({ at, frame }) => ((frame.result?.sessions as Record<string, unknown>[] | undefined) ?? []).filter((item) => item.session_id === id).map((row) => ({ at, row })));
    const refresh = tab.getByRole("button", { name: "Refresh now", exact: true });
    let asked = 0;
    const resident = await until(async () => {
      if (rows().some(({ row }) => row.in_use === true && row.resident === true)) return true;
      if (performance.now() - asked > 1000 && await refresh.isEnabled({ timeout: 1000 }).catch(() => false)) { asked = performance.now(); await refresh.click({ timeout: 1000 }).catch(() => {}); }
      return false;
    }, 10_000);
    if (!resident) {
      const lines = rows().map(({ at, row }) => `${((at - closedAt) / 1000).toFixed(2)} s after close: in_use=${row.in_use} resident=${row.resident}`);
      throw new Error(`grace: no list_sessions row marked the closed tab's session in use and resident within 10 s (${((performance.now() - closedAt) / 1000).toFixed(1)} s after close)\n${lines.join("\n") || "no row for the session"}\nserve's last row: ${JSON.stringify(rows().at(-1)?.row ?? null)}`);
    }
    const button = tab.locator(".sessions-actions").getByRole("button", { name: /continue in chat/i });
    await button.and(tab.locator(":enabled")).waitFor();
    if (await tab.getByText(sessionOwned).count()) throw new Error("grace: the sessions view says another zeta process holds this serve's own session");
    if (screenshots) {
      await tab.screenshot({ path: join(screenshots, "grace-continue-1440.png"), fullPage: true });
      const narrow = await browser.newPage({ viewport: { width: 390, height: 844 } });
      try {
        await narrow.goto(`${origin}/sessions/${id}`);
        await narrow.locator(".sessions-actions").getByRole("button", { name: /continue in chat/i }).and(narrow.locator(":enabled")).waitFor(wait);
        await narrow.screenshot({ path: join(screenshots, "grace-continue-390.png"), fullPage: true });
      } finally {
        await narrow.close();
      }
    }
    await button.click();
    const composer = tab.getByRole("textbox", { name: "message", exact: true });
    await tab.waitForURL((url) => url.searchParams.get("chat") === id);
    await composer.waitFor();
    const frames = seen.map(({ frame }) => frame);
    const resumed = frames.find((frame) => frame.method === "resume" && frame.params?.session_id === id);
    const reply = resumed && frames.find((frame) => frame.method === undefined && frame.id === resumed.id && (frame.result || frame.error));
    if (!reply?.result) throw new Error(`grace: continue did not reclaim the session: ${JSON.stringify(reply ?? null)}`);
    if (!await composer.isEditable()) throw new Error("grace: the continued chat opened read-only");
    const seconds = (performance.now() - closedAt) / 1000;
    if (seconds >= 90) throw new Error(`grace: the check took ${seconds.toFixed(1)} s, past zeta's 90 s grace, so it proves nothing`);
    console.log(`grace: ${seconds.toFixed(1)} s after the tab closed, the resident row kept continue enabled with no owned notice; continue reclaimed ${id}`);
  } finally {
    await tab.close();
  }
}
