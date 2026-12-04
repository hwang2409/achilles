import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Browser, Page } from "../../apps/web/node_modules/playwright";
import { createHarness, root, zeta, zetaRef } from "./harness";
import { chatJourneys, chatTab, type Gate } from "./chat";
import { isRestartConsoleError } from "./restart-console";
import { gateAccountSwitch } from "./auth";
import { gateCapacity, gateNoEmptyChat, gatePark } from "./sessions";
import { pageJourneys, seedPages } from "./pages";
import { gateNotifications } from "./notify";
import { dockerEnv, ensureDockerImage } from "../dockerEnv";
import { awaitOldChatMoved, gatePagesProject, seedOldChat } from "../gate-pages-project";
import { gateServeCwd } from "../gate-serve-cwd";

// the real-zeta gate: the built web app (apps/web/dist) on a real achilles and the pinned zeta, in headless chromium
if (!await Bun.file(join(root, "apps/web/dist/index.html")).exists()) throw new Error("apps/web/dist has no build: run (cd apps/web && bun run build)");
const { chromium } = await import(pathToFileURL(join(root, "apps/web/node_modules/playwright/index.mjs")).href);

// pull the page build image up front: the build journey then measures the build, not a cold pull, and missing docker fails here by name
const buildImage = (await readFile(join(root, "src/achilles/page_build.py"), "utf8")).match(/^_BUILD_IMAGE = "([^"]+)"$/m)?.[1];
if (!buildImage) throw new Error("src/achilles/page_build.py has no _BUILD_IMAGE");
await ensureDockerImage(buildImage, process.env);
if (process.env.SCREENSHOT_DIR) {
  const scratch = await realpath(join(homedir(), ".zeta/scratch"));
  const captures = await realpath(process.env.SCREENSHOT_DIR);
  if (!captures.startsWith(`${scratch}/`)) throw new Error("create SCREENSHOT_DIR inside ~/.zeta/scratch first");
  process.env.SCREENSHOT_DIR = captures;
}
const harness = await createHarness();
let neutralPages: string | undefined;
const { temp, zetaHome, achillesHome, ownDiscovery, cwd, secrets, readDiscovery, start, waitFor, waitForExit, startAchilles, logs, frameLog } = harness;
const journeys: { name: string; ms: number }[] = [];
let passed = false;
let browser: Browser | undefined;
const open = new Set<Page>();
let sockets = 0;
// a page error, a console error, or an http error fails the journey, except the ones a journey provokes on purpose
const allowed: { journey: string; status: number; path: RegExp; why: string }[] = [
  { journey: "auth error -> account switch -> reply", status: 503, path: /^\/api\/zeta\/discovery$/, why: "the journey restarts zeta with the tab open; achilles answers 503 until the new zeta writes its discovery" },
  { journey: "legacy addresses open the same chat or page", status: 404, path: /^\/api\/pages\/no-such-page$/, why: "/no-such-page is looked up as a page id before it falls back to /" },
  { journey: "notifications", status: 503, path: /^\/api\/zeta\/discovery$/, why: "the journey routes discovery to 503: its fixture chats have no zeta" },
  { journey: "notifications", status: 403, path: /^\/api\/chats$/, why: "the writer tab navigates to /api/chats to be a same-origin document that is not the app; a navigation is not a same-origin request" },
];
let current = "";
let browserErrors: string[] = [];
let restartingPage: Page | undefined;
const isAllowed = (status: number, url: string) => {
  const path = URL.canParse(url) ? new URL(url).pathname : url;
  return allowed.some((item) => item.journey === current && item.status === status && item.path.test(path));
};
const watch = (page: Page) => {
  page.on("pageerror", (error) => browserErrors.push(`page error at ${page.url()}: ${error.message}`));
  page.on("response", (response) => {
    if (response.status() >= 400 && !isAllowed(response.status(), response.url()))
      browserErrors.push(`http ${response.status()}: ${response.request().method()} ${response.url()}`);
  });
  page.on("console", (message) => {
    if (message.type() !== "error") return;
    const text = message.text();
    const { url } = message.location();
    if (isRestartConsoleError(page === restartingPage, text, url, harness.origin)) return;
    // chromium logs each failed load as "the server responded with a status of <n>": allowed when its response is
    const status = Number(text.match(/status of (\d+)/)?.[1]);
    if (!isAllowed(status, url)) browserErrors.push(`console error at ${url}: ${text}`);
  });
};
const openTab = async () => {
  const page = await browser!.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(20_000);
  watch(page);
  // every zeta frame goes to frames.log, written (with tokens redacted) only when the gate fails
  page.on("websocket", (socket) => {
    const id = ++sockets;
    socket.on("framesent", ({ payload }) => frameLog.push([new Date().toISOString(), id, "sent", String(payload)]));
    socket.on("framereceived", ({ payload }) => frameLog.push([new Date().toISOString(), id, "received", String(payload)]));
  });
  open.add(page);
  return page;
};

/** Runs one journey and names it in the log with its time. */
async function journey(name: string, run: () => Promise<void>) {
  const started = performance.now();
  console.log(`journey ${name}: start`);
  current = name;
  browserErrors = [];
  try {
    await run();
    if (browserErrors.length) throw new Error(`browser errors:\n${browserErrors.join("\n")}`);
  }
  catch (error) {
    // what each open tab showed when the journey failed: synthetic text only
    const shown = [];
    for (const page of open)
      shown.push(`${page.url()}\n${(await page.locator("body").innerText({ timeout: 2_000 }).catch(() => "<unreadable>")).slice(0, 3_000)}`);
    throw new Error(`journey ${name} failed\n--- open tabs ---\n${shown.join("\n---\n")}`, { cause: error });
  } finally {
    for (const page of open) await page.close().catch(() => {});
    open.clear();
  }
  const ms = Math.round(performance.now() - started);
  journeys.push({ name, ms });
  console.log(`journey ${name}: passed in ${ms} ms`);
}

try {
  await Bun.spawn(["git", "init", "-q", cwd]).exited;
  await mkdir(join(achillesHome, "run"), { recursive: true, mode: 0o700 });
  await Bun.write(join(cwd, "fixture.txt"), "synthetic fixture\n");
  // Home sessions must stay in the serve's pages project. Keep only that tree in neutral temp;
  // the harness still owns the separate Docker-visible page build cache.
  const pagesRoot = join(achillesHome, "pages");
  const neutralTemp = await realpath(process.platform === "darwin" ? "/private/tmp" : "/tmp");
  neutralPages = await mkdtemp(join(neutralTemp, "achilles-tool-fixture-"));
  await symlink(neutralPages, pagesRoot);
  const surfaceCwd = join(neutralPages, "home", "workspace");
  await mkdir(surfaceCwd, { recursive: true, mode: 0o700 });
  await Bun.write(join(surfaceCwd, "fixture.txt"), "synthetic fixture\n");
  const release = join(temp, "release");
  await mkdir(release);
  const env: NodeJS.ProcessEnv = {
    // achilles runs page builds in docker on the same daemon as the pull above
    ...dockerEnv(process.env),
    ZETA_TOOL_SUBPROCESS: undefined,
    PYTHONPATH: zeta,
    ZETA_HOME: zetaHome,
    ZETA_ACCOUNT_HOME: zetaHome,
    ACHILLES_HOME: achillesHome,
    ZETA_PROOF_WORKTREE: root,
    ZETA_PROOF_CWD: cwd,
    ZETA_PROOF_SURFACE_CWD: surfaceCwd,
    ZETA_PROOF_SERVE_CWD: pagesRoot,
    ZETA_PROOF_DISCOVERY: ownDiscovery,
    ZETA_PROOF_RELEASE_DIR: release,
    ACHILLES_ZETA_DISCOVERY: ownDiscovery,
    ACHILLES_ZETA_HOME: zetaHome,
  };
  // the launcher's serve in the pages root reads its chats by id (own temp homes; short: zeta's unix socket path)
  await journey("serve cwd reads chats by id", () => gateServeCwd(zeta, (args, serveEnv, serveCwd) => start(args[0]!, args.slice(1), serveEnv, serveCwd), async (child) => {
    child.kill("SIGTERM");
    if (!await waitForExit(child, 15_000)) throw new Error("serve cwd: zeta serve did not exit");
  }, join(temp, "sc")));
  browser = await chromium.launch({ headless: true });

  // the account journey runs first, on its own achilles and zeta homes: its achilles picks the port every later one reuses
  await journey("auth error -> account switch -> reply", () => gateAccountSwitch(openTab, harness, env));

  env.ZETA_PROOF_ORIGIN = harness.origin;
  // each zeta trusts this achilles as its global MCP server: the chats' page tools bind to it
  const trustAchilles = (home: string) => Bun.write(join(home, "mcp.json"), JSON.stringify({ servers: { achilles: { transport: "streamable-http", url: `${harness.origin}/mcp/` } } }));
  await trustAchilles(zetaHome);
  start("uv", ["run", "--project", zeta, "python", join(root, "scripts/gate/chat-server.py")], env);
  await waitFor(async () => await Bun.file(ownDiscovery).exists(), "chat zeta discovery");
  const own = await readDiscovery(ownDiscovery);
  for (const key of ["controller_token", "observer_token"]) if (typeof own[key] === "string") secrets.push(own[key]);
  await seedPages(start, waitForExit, env);
  // a project-less page chat from before the pages project: the first tab moves it in
  const oldChat = await seedOldChat(own, achillesHome, "gate-page-45");
  // achilles knows it as an unsent chat of that page, so no chat list shows it
  const oldRow = start("uv", ["run", "python", "-c", "import sys; from achilles.web import _database; db=_database(); db.execute(\"INSERT INTO chat(session_id,page_id,created_at,updated_at,message_sent) VALUES(?,'gate-page-45','2025-01-01','2025-01-01',0)\", (sys.argv[1],)); db.commit(); db.close()", oldChat], env);
  if (!await waitForExit(oldRow, 15_000) || oldRow.exitCode !== 0) throw new Error("could not seed the old chat's row");
  let app = await startAchilles(env, "achilles");
  await awaitOldChatMoved(browser!, harness.origin, achillesHome);
  const gate: Gate = {
    tab: openTab, origin: harness.origin, waitFor, release: (name) => writeFile(join(release, name), "release"),
    restartAchilles: async (page) => {
      restartingPage = page;
      try {
        app.kill("SIGTERM");
        if (!await waitForExit(app, 15_000)) throw new Error("achilles did not exit on SIGTERM");
        app = await startAchilles(env, "restarted achilles");
        await chatTab(page).status.getByRole("status").getByText("connected", { exact: true }).waitFor({ state: "visible" });
      } finally {
        restartingPage = undefined;
      }
    },
  };
  await chatJourneys(gate, journey, surfaceCwd, secrets);
  await pageJourneys(gate, journey, { achillesHome, releaseDir: release, secrets });
  await journey("one pages project after restarts", async () => {
    const tab = await openTab();
    await tab.goto(harness.origin);
    const { chats } = await tab.evaluate(async () => (await fetch("/api/chats?limit=200")).json()) as { chats: { session_id: string; page_id: string }[] };
    const pageChat = chats.find((chat) => chat.page_id !== "home" && chat.session_id !== oldChat);
    if (!pageChat) throw new Error("no page chat from the journeys above");
    await gatePagesProject(await readDiscovery(ownDiscovery), achillesHome, pageChat.session_id, oldChat);
  });

  // the scripted zetas below answer only their own journey: the browser reaches them through a routed discovery
  const scripted = async (name: string, script: string, extra: NodeJS.ProcessEnv = {}) => {
    const home = join(temp, name);
    const discovery = join(home, "ws.json");
    await mkdir(home, { mode: 0o700 });
    await trustAchilles(home);
    const child = start("uv", ["run", "--project", zeta, "python", join(root, "scripts", script)], {
      ...env, ZETA_HOME: home, ZETA_ACCOUNT_HOME: home, ZETA_PROOF_DISCOVERY: discovery, ...extra,
    });
    await waitFor(async () => await Bun.file(discovery).exists(), `${name} zeta discovery`);
    const found = await readDiscovery(discovery);
    return { home, child, discovery: { ...found, url: `ws://127.0.0.1:${found.port}` } };
  };
  const stop = async (child: ReturnType<typeof start>) => {
    child.kill("SIGTERM");
    if (!await waitForExit(child, 15_000)) throw new Error("scripted zeta did not exit");
  };
  // a fresh zeta: the chats of the journeys above stay loaded in zeta's grace, and its resident cap counts them
  const cap = await scripted("cap", "gate/chat-server.py");
  await journey("controller capacity and Take control", () => gateCapacity(gate, cap.discovery));
  await stop(cap.child);
  const park = await scripted("park", "park-server.py", { ZETA_PARK_RELEASE: join(temp, "park", "release") });
  await journey("session park and reclaim", () => gatePark(gate, park.discovery, join(park.home, "release")));
  await stop(park.child);
  const empty = await scripted("empty", "no-empty-chat-server.py");
  await journey("no empty chat on load", () => gateNoEmptyChat(gate, empty.discovery, empty.home));
  await stop(empty.child);
  // last: its fixture chats have no zeta session behind them
  await journey("notifications", () => gateNotifications(browser!, harness.origin, waitFor, watch));

  const captured = [...logs.values()].join("\n");
  if (secrets.some((secret) => captured.includes(secret))) throw new Error("captured output contains a zeta token");
  passed = true;
  console.log(`real-zeta gate passed on zeta ${zetaRef}: ${journeys.map(({ name, ms }) => `${name} (${ms} ms)`).join("; ")}`);
} finally {
  try {
    await harness.cleanup(passed, browser);
  } finally {
    if (neutralPages) await rm(neutralPages, { recursive: true, force: true });
  }
}
if (!passed) process.exitCode = 1;
