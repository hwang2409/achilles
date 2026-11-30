import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { AgentSurface } from "../App";
import { useBuildActivity, type BuildActivity } from "../create/buildActivity";
import { AppShell, type AppShellProps } from "../AppShell";
import { PageHealth } from "../page/PageHealth";
import { PagesLanding } from "../page/PagesLanding";
import { LibraryModule } from "../library/LibraryModule";
import { TelemetryModule } from "../telemetry/TelemetryModule";
import { useMemoryActions } from "../projects/MemoryActions";
import { ProjectsModule } from "../projects/ProjectsModule";
import { createChildControls } from "../agents/childControls";
import { createChildSendOwner } from "../agents/childSend";
import { AgentsModule } from "../agents/AgentsModule";
import { SessionsModule } from "../sessions/SessionsModule";
import { continuationHref, mappingFailed } from "../sessions/continueChat";
import { McpModule } from "../mcp/McpModule";
import { createMcpOwner } from "../mcp/mcpOwner";
import { createAccountLogin } from "../accounts/accountLogin";
import { AccountSwitchProvider } from "../accounts/AccountSwitchReview";
import { AccountsModule } from "../accounts/AccountsModule";
import { SettingsModule } from "../settings/SettingsModule";
import { SettingsPlace } from "../settings/SettingsPlace";
import { createConnection, isObserverPresentation, supportsFeature, supportsRequest, type Connection } from "../zeta";
import { libraryMethods, type LibraryKind } from "../library/catalog";
import { createLibraryWriter, writeAccess, type LibraryWriter } from "../library/libraryWrites";
import type { CreateDraft, EditDraft } from "../library/LibraryEditor";
import type { ZetaClient } from "@fulcrum/zeta";
import { useAgentNavAdapter } from "./AgentNavAdapter";
import { subscribeRowWrites } from "../zeta/rowState";
import { useSettings } from "../settings";
import { notificationsSupported } from "../notify";
import { ModuleFrame, ModuleState } from "./ModuleState";
import { canonicalPath, chatsRoute, createRoute, matchSurfaceRoute, newChatIntent, settingsRoute, surfaceHref, type SurfaceRoute } from "./routes";

const connectionLabels: Partial<Record<Connection["state"]["phase"], string>> = { connected: "zeta connected", connecting: "connecting to zeta", not_running: "zeta is not running" };

// an old address (/accounts, /connections/…, /telemetry/…, /settings#…) takes its Settings one in place, so Back skips it
function canonicalize() {
  const moved = canonicalPath(location.pathname, location.hash);
  if (!moved) return;
  const next = new URL(moved, location.href);
  next.search = location.search;
  history.replaceState(history.state, "", next);
}

const isCatalog = (pathname: string) => { const route = matchSurfaceRoute(pathname); return route !== undefined && route !== chatsRoute && route !== createRoute; };

export function SurfaceRouter() {
  const [{ connection, catalog }] = useState(() => {
    canonicalize();
    const catalog = isCatalog(location.pathname);
    // every tab is its own zeta controller; it falls back to observer only when zeta has no free control slot.
    return { connection: createConnection({ origin: location.origin }), catalog };
  });
  // on a module page a tab switch (Tabs) moves the address in place, and the route follows it on the same connection.
  // the chat surface keeps its own address handling; an address outside the module pages loads that page
  const [pathname, setPathname] = useState(() => location.pathname);
  useEffect(() => {
    if (!catalog) return;
    const moved = () => { canonicalize(); if (isCatalog(location.pathname)) setPathname(location.pathname); else location.reload(); };
    addEventListener("popstate", moved);
    return () => removeEventListener("popstate", moved);
  }, [catalog]);
  const route = matchSurfaceRoute(pathname);
  const connectionState = useSyncExternalStore(connection.subscribe, () => connection.state);
  const client = connection.client;
  const [accountLogin] = useState(() => createAccountLogin(connection));
  useEffect(() => () => { accountLogin.stop(); connection.stop(); }, [accountLogin, connection]);
  const phase = connectionState.phase;
  const connectionStatus = { connected: phase === "connected", label: connectionLabels[phase] ?? "zeta is disconnected" };
  const observer = isObserverPresentation(connectionState, connection.observerPresentation);
  const controller = connectionState.phase === "connected" && connectionState.authority === "controller";
  // the last take-control refusal shows in the banner, whichever button asked; the router holds it so a remount keeps it.
  const [controlFeedback, setControlFeedback] = useState<string | null>(null);
  useEffect(() => { if (controller) setControlFeedback(null); }, [controller]);
  // the library drafts live here: a socket replace unmounts the library module, not the router.
  const [libraryDrafts] = useState(() => new Map<string, CreateDraft>());
  const [libraryEdits] = useState(() => new Map<LibraryKind, EditDraft>());
  // reveals a dropped socket cut short: the drop unmounts the projects module, and the reveal says why on remount.
  const [projectsDropped] = useState(() => new Set<string>());
  const memoryActions = useMemoryActions({
    live: () => connection.state.phase === "connected" && connection.state.authority === "controller" ? connection.client : null,
    take: connection.takeControl,
  });
  // the one library writer: a save and its outcome outlive the remount; it settles reads on the current client.
  const [libraryWriter] = useState(() => createLibraryWriter(undefined, () => connection.client));
  // the chat tab's agent controls: owners outlive a socket replace.
  const [childControls] = useState(() => createChildControls(connection));
  const [childSend] = useState(() => createChildSendOwner(connection));
  const [mcpOwner] = useState(() => createMcpOwner({
    live: () => connection.client,
    acquire: async () => await connection.takeControl() === null && connection.state.phase === "connected"
      && connection.state.authority === "controller" ? connection.client : null,
  }));
  const [liveClient] = useState(() => () => connection.client);
  const takeControl = async () => {
    setControlFeedback(null);
    const reason = await connection.takeControl();
    setControlFeedback(reason);
    return reason;
  };
  const continuing = useRef(false);
  const continueSession = async (id: string, signal: AbortSignal): Promise<string | null> => {
    if (continuing.current) return "opening this session in chat…";
    continuing.current = true;
    try {
      const reason = await connection.takeControl();
      if (reason) return reason;
      if (connection.state.phase !== "connected" || connection.state.authority !== "controller") return "connect to zeta to continue this session in chat.";
      signal.throwIfAborted();
      const href = await continuationHref(id, signal);
      signal.throwIfAborted();
      location.assign(href);
      return null;
    } catch {
      return mappingFailed;
    } finally {
      continuing.current = false;
    }
  };
  const observerBanner = observer && <ObserverBanner takeControl={takeControl} feedback={controlFeedback} />;
  const renderShell: RenderShell = (props) => <BuildShell {...props} client={client} />;
  if (!catalog) {
    return <AccountSwitchProvider connection={connection}><AgentSurface accountLogin={accountLogin} connection={connection} childControls={childControls} childSend={childSend} client={client} connectionState={connectionState} observerBanner={observerBanner} renderShell={renderShell}
      current={route ?? chatsRoute} homeAlias={chatsRoute.path} connectionStatus={connectionStatus} /></AccountSwitchProvider>;
  }
  if (!route) return null;
  const connecting = phase === "connected" || (phase === "connecting" && connectionState.attempt === 0);
  let content: ReactNode;
  if (route.id === "telemetry" || route.id === "skills" || route.id === "agent-profiles" || route.id === "projects") {
    content = client ? (route.id === "telemetry" ? <TelemetryModule client={client} pathname={pathname}
      control={{ withControl: (read) => connection.withControl(read), live: liveClient }} />
      : route.id === "projects" ? <ProjectsModule client={client} actions={memoryActions} control={{ observer: !controller, withControl: (read) => connection.withControl(read), dropped: projectsDropped }} />
      : <LibraryModule key={route.id} client={client} kind={route.id} reads={libraryReads(client, route.id)}
        write={libraryWrite(client, route.id, controller, takeControl, controller ? null : controlFeedback, libraryDrafts, libraryEdits, libraryWriter)} />) : <ModuleFrame title={route.label}>
      {connecting ? <ModuleState kind="loading" title="connecting to zeta…" />
        : <ModuleState kind="offline" title="could not connect to zeta" detail="retrying automatically" action={{ label: "retry now", run: () => connection.retryNow() }} />}
    </ModuleFrame>;
  } else if (route.id === "agents") {
    content = <AgentsModule client={client} connecting={connecting} retry={() => connection.retryNow()} />;
  } else if (route.id === "connections") {
    content = <McpModule client={client} owner={mcpOwner} pathname={pathname} connecting={connecting} retryConnection={() => connection.retryNow()} controller={controller} takeControl={takeControl} />;
  } else if (route.id === "settings") {
    content = <SettingsModule client={client} connecting={connecting} controller={controller} />;
  } else if (route.id === "accounts") {
    content = <AccountsModule login={accountLogin} client={client} connecting={connecting} connection={connection} />;
  } else if (route.id !== "pages") {
    content = <ModuleFrame title={route.label}><ModuleState kind="unsupported" title="not available in this build" /></ModuleFrame>;
  }
  if (route === settingsRoute || route.parent === settingsRoute.id) content = <SettingsPlace current={route}>{content}</SettingsPlace>;
  return <CatalogShell renderShell={renderShell} route={route} connectionStatus={connectionStatus} banner={observerBanner}
    sessions={route.id === "sessions" ? { client, connecting, retry: () => connection.retryNow(), continueSession } : undefined}>{content}{route.id === "projects" && memoryActions.dialog}</CatalogShell>;
}

// library_read_v1 path when hello granted it; each exact method is checked, so a catalog can work without its read.
function libraryReads(client: ZetaClient, kind: LibraryKind) {
  const methods = libraryMethods(kind);
  const granted = supportsFeature(client, "library_read_v1");
  return { catalog: granted && supportsRequest(client, methods.catalog), read: granted && supportsRequest(client, methods.read) };
}

function libraryWrite(client: ZetaClient, kind: LibraryKind, controller: boolean, takeControl: () => Promise<string | null>, feedback: string | null, drafts: Map<string, CreateDraft>, edits: Map<LibraryKind, EditDraft>, writer: LibraryWriter) {
  const access = writeAccess(client, kind, controller);
  return access === "none" ? null : { controller, allowed: access === "allowed", takeControl, feedback, drafts, edits, writer };
}

type BuildShellProps = Omit<AppShellProps, "activity" | "children"> & { children: (activity: BuildActivity) => ReactNode };
export type RenderShell = (props: BuildShellProps) => ReactNode;

function BuildShell({ client, children, ...props }: BuildShellProps & { client: ZetaClient | null }) {
  const { recentChats, pageCatalog, reloadPages } = props.nav;
  const activity = useBuildActivity({ client, chats: recentChats, pages: pageCatalog.error ? null : pageCatalog.items, reloadPages });
  return <AppShell {...props} activity={activity}>{children(activity)}</AppShell>;
}

function CatalogShell({ renderShell, route, connectionStatus, banner, children, sessions }: { renderShell: RenderShell; route: SurfaceRoute; connectionStatus: { label: string; connected: boolean }; banner?: ReactNode; children: ReactNode; sessions?: Pick<React.ComponentProps<typeof SessionsModule>, "client" | "connecting" | "retry" | "continueSession"> }) {
  const nav = useAgentNavAdapter({ sessionId: null, waiting: 0, canWrite: false, refreshKey: 0, pageRefreshKey: 0 });
  // while notifications are on, a chat write in another tab of this browser loads the list again, as on a chat page, so
  // this tab's notifications follow it
  const notify = useSettings().notify && notificationsSupported();
  const reload = useRef(nav.catalog.reload);
  reload.current = nav.catalog.reload;
  useEffect(() => notify ? subscribeRowWrites(() => reload.current()) : undefined, [notify]);
  const newChat = () => location.assign(surfaceHref(chatsRoute.path) + newChatIntent);
  const health = route.id === "pages" && /^\/pages\/health\/(home|[a-f0-9]{24})(?:\/(revision|render)\/([0-9]{1,18}))?\/?$/.exec(location.pathname);
  return renderShell({ current: route, nav, banner, connectionStatus,
    newChat: { available: connectionStatus.connected, run: newChat },
    children: () => route.id === "pages" ? health ? <PageHealth pageId={health[1]} revision={health[2] === "revision" ? health[3] : undefined} render={health[2] === "render" ? health[3] : undefined} /> : <PagesLanding catalog={nav.pageCatalog} reload={nav.reloadPages} more={nav.morePages} />
      : sessions ? <SessionsModule {...sessions} newChat={newChat} chats={nav.recentChats} /> : children,
  });
}

// shown only when zeta refused this tab a control slot (too many controlling tabs, or a client in the other mode).
function ObserverBanner({ takeControl, feedback }: { takeControl: () => Promise<string | null>; feedback: string | null }) {
  const [working, setWorking] = useState(false);
  // aria-disabled, not disabled: a disabled button drops focus to <body> during the attempt.
  const take = async () => {
    setWorking(true);
    await takeControl();
    setWorking(false);
  };
  return <aside className="observer-banner" aria-label="observer mode">
    <p>
      <strong>zeta is full.</strong>{" "}
      <span id="tab-authority-description">this tab is read-only and shows updates. close another zeta tab, then take control.</span>
      {/* the next line of the text, so it sits right under it, not under the taller button */}
      <span id="take-control-feedback" role="status">{feedback}</span>
    </p>
    <div className="observer-action"><button type="button" className="primary" aria-describedby={feedback ? "take-control-feedback" : undefined} onClick={() => { if (!working) void take(); }} aria-disabled={working}>{working ? "taking control…" : "take control"}</button></div>
  </aside>;
}
