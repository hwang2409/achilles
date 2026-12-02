import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "../../apps/web/node_modules/playwright";
import { createClient, webSocketTransport } from "../../apps/web/node_modules/@fulcrum/zeta/dist/index.js";
import { chatTab, type Gate } from "./chat";

export type Discovery = { url: string; controller_token: string; observer_token: string; port: number };
type Frame = { dir: "sent" | "received"; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown> };

// every json frame a page's sockets send and receive, in order
export function recordFrames(page: Page) {
  const frames: Frame[] = [];
  page.on("websocket", (socket) => {
    const record = (dir: Frame["dir"]) => ({ payload }: { payload: string | Buffer }) => {
      try { frames.push({ dir, ...JSON.parse(String(payload)) }); } catch { /* not json */ }
    };
    socket.on("framesent", record("sent"));
    socket.on("framereceived", record("received"));
  });
  return frames;
}

// a stuck zeta fails the step by name instead of hanging the job
const within = <T>(work: Promise<T>, label: string) =>
  Promise.race([work, Bun.sleep(10_000).then((): never => { throw new Error(`${label} took over 10 s`); })]);

// a page that reaches the journey's own scripted zeta: achilles' discovery answer, with that zeta's address and tokens
const routeTo = (page: Page, discovery: Discovery) =>
  page.route("**/api/zeta/discovery", async (route) => route.fulfill({ json: { ...await (await route.fetch()).json(), ...discovery } }));

/** Zeta admits 16 session-holding controllers. A tab past the cap reads the chat with a reason and Take control; once a
 * controller leaves, Take control makes it write without a reload. */
export async function gateCapacity(gate: Gate, discovery: Discovery) {
  const holder = await gate.tab();
  const reader = await gate.tab();
  const fillers: ReturnType<typeof createClient>[] = [];
  try {
    for (const page of [holder, reader]) await routeTo(page, discovery);
    await holder.goto(gate.origin);
    const id = await chatTab(holder).create("capacity chat");
    for (;;) {
      if (fillers.length >= 16) throw new Error("zeta admitted more than sixteen session-holding controllers");
      const filler = createClient(await within(webSocketTransport(discovery.url, ["zeta.v1", `zeta.bearer.${discovery.controller_token}`]), "filler connect"));
      try { await within(filler.hello(["multi_controller"], "controller"), "filler hello"); }
      catch (error) {
        filler.close();
        if ((error as { code?: unknown }).code === -32001) break;
        throw error;
      }
      fillers.push(filler);
      await within(filler.request("new_session", {}), "filler new_session");
    }
    if (!fillers.length) throw new Error("no controller slot was left for the fillers");
    console.log(`capacity: ${fillers.length} session-holding controllers filled zeta next to the chat tab`);
    const tab = chatTab(reader);
    await reader.goto(`${gate.origin}/chats/${id}`);
    await tab.status.getByRole("status").getByText("Read-only · zeta is full", { exact: true }).waitFor();
    await tab.text("reply: capacity chat").waitFor();
    if (await tab.composer.isEditable()) throw new Error("a tab past the controller cap could edit the composer");
    const take = reader.getByRole("button", { name: "Take control", exact: true });
    // the chat tab leaves: its slot and its chat are free
    await holder.close();
    await take.click();
    await tab.status.getByRole("status").getByText("connected", { exact: true }).waitFor({ state: "attached" });
    if (reader.url() !== `${gate.origin}/chats/${id}`) throw new Error(`take control left the chat: ${reader.url()}`);
    await gate.waitFor(() => tab.composer.isEditable(), "composer editable after Take control");
    await tab.send("after take control");
    await tab.text("reply: after take control").waitFor();
  } finally {
    for (const filler of fillers) filler.close();
  }
}

/** session_park: a tab keeps up to three chats running while it shows another; a reload takes them back, oldest first,
 * and opening a parked chat shows its live turn, which then finishes there. */
export async function gatePark(gate: Gate, discovery: Discovery, release: string) {
  const page = await gate.tab();
  const frames = recordFrames(page);
  const tab = chatTab(page);
  const parked = (since: number) => frames.slice(since).filter((frame) => Array.isArray(frame.result?.parked_sessions)).at(-1)?.result!.parked_sessions as { session_id: string }[] | undefined;
  {
    await routeTo(page, discovery);
    await page.goto(gate.origin);
    const ids: string[] = [];
    for (let n = 1; n <= 4; n++) {
      ids.push(await tab.create(`park hold ${n}`, ""));
      await tab.text("park started").waitFor();
      await tab.stop.waitFor();
    }
    await gate.waitFor(async () => JSON.stringify(parked(0)?.map((row) => row.session_id)) === JSON.stringify(ids.slice(0, 3)), "zeta lists the first three chats as parked");
    // a fifth busy chat would park a fourth: zeta refuses, and the tab says why
    await page.getByRole("complementary", { name: "Workspace sidebar" }).getByRole("link", { name: "New chat", exact: true }).click();
    await tab.send("park hold 5");
    await tab.queue.getByText("this tab already keeps the most chats running that zeta allows").waitFor();
    // a reload takes the parked chats back before the shown one opens
    await page.goto(`${gate.origin}/chats/${ids[3]}`);
    const before = frames.length;
    await page.reload();
    await tab.text("park started").waitFor();
    const order = frames.slice(before).filter((frame) => frame.dir === "sent" && frame.method === "resume").map((frame) => frame.params?.session_id);
    if (JSON.stringify(order.slice(0, 4)) !== JSON.stringify(ids)) throw new Error(`reload did not reclaim the parked chats first: ${JSON.stringify(order)}`);
    // the oldest parked chat opens on its live turn, and its reply finishes there
    await tab.chats.getByRole("link", { name: "park hold 1" }).click();
    await page.waitForURL(`${gate.origin}/chats/${ids[0]}`);
    await tab.stop.waitFor();
    await Bun.write(release, "release");
    await tab.text(/park finished/).waitFor({ timeout: 30_000 });
    await tab.stop.waitFor({ state: "detached" });
  }
}

// what zeta wrote for chats: session folders, and rows in every project's sessions.jsonl
async function zetaSessions(home: string) {
  const folders = await readdir(join(home, "sessions"), { withFileTypes: true }).then((entries) => entries.filter((entry) => entry.isDirectory()).length, () => 0);
  let rows = 0;
  for (const project of await readdir(join(home, "projects")).catch(() => [] as string[]))
    rows += (await readFile(join(home, "projects", project, "sessions.jsonl"), "utf8").catch(() => "")).split("\n").filter((line) => line.trim()).length;
  return { folders, rows };
}

/** A page load is not a send: loading home, a new chat and a chat's link three times each makes no zeta session, also in
 * a second tab while the first holds the chat; the first send makes exactly one. */
export async function gateNoEmptyChat(gate: Gate, discovery: Discovery, home: string) {
  const holder = await gate.tab();
  const visitor = await gate.tab();
  {
    let expected = await zetaSessions(home);
    const expect = async (label: string) => {
      const now = await zetaSessions(home);
      if (now.folders !== expected.folders || now.rows !== expected.rows) throw new Error(`${label}: expected ${JSON.stringify(expected)} zeta sessions, got ${JSON.stringify(now)}`);
    };
    const loads = async (page: Page, paths: string[], label: string) => {
      for (const path of paths) for (let n = 1; n <= 3; n++) {
        await page.goto(`${gate.origin}${path}`);
        await page.getByRole("contentinfo", { name: "Workspace status" }).getByRole("status").getByText("connected", { exact: true }).waitFor({ state: "attached" });
        // a create that followed the load would have started by now
        await Bun.sleep(1_500);
        await expect(`${label}: load ${n} of ${path}`);
      }
    };
    for (const page of [holder, visitor]) await routeTo(page, discovery);
    await loads(holder, ["/", "/chats/new"], "before any send");
    const tab = chatTab(holder);
    const id = await tab.create("no empty chat: first send", "fixture reply");
    expected = { folders: expected.folders + 1, rows: expected.rows + 1 };
    await expect("the first send");
    await loads(visitor, ["/", "/chats/new", `/chats/${id}`], "while another tab holds the chat");
  }
}
