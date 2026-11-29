import { createContext, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { CommandPalette, ShortcutsSheet, type PaletteEntry } from "./CommandPalette";
import { SettingsDialog } from "./SettingsDialog";
import { updateSettings, useSettings } from "./settings";
import { hasAppModifier, isEditableTarget, modKey, restorableFocus, useFocusAfterCommit, useModalFocus } from "./keyboard";
import { PageChatCatalog, titleOf, type useAgentNavAdapter } from "./surface/AgentNavAdapter";
import { WRITE_SURFACE } from "./writeSurfaces";

import { ShellDock } from "./surface/ModuleState";
import type { BuildActivity } from "./create/buildActivity";
import { BuildStatus, NavIcon, SurfaceNav } from "./surface/SurfaceNav";
import { SidebarResizer, useSidebarWidth } from "./surface/SidebarResizer";
import type { CreateModeOwner } from "./create/createMode";
import { surfaceHref, type SurfaceRoute } from "./surface/routes";
import { Button, ButtonLink } from "./surface/Button";

/** Opens the browser display settings dialog; the settings place provides it. */
export const DisplaySettings = createContext<() => void>(() => {});

type WorkspaceActions = {
  canWrite: boolean;
  serverForcesAsk?: boolean;
  createMode?: CreateModeOwner;
};

export type AppShellProps = {
  activity: BuildActivity;
  current: SurfaceRoute;
  nav: ReturnType<typeof useAgentNavAdapter>;
  workspace?: WorkspaceActions;
  newChat: { available: boolean; pending?: boolean; run: () => void };
  connectionStatus: { label: string; connected: boolean };
  hasComposer?: boolean;
  banner?: ReactNode;
  header?: ReactNode;
  children: ReactNode;
};

// Short screens use a drawer too. Keep this breakpoint in sync with shell.css.
const DRAWER_MEDIA = "(max-width: 760px), (max-height: 500px)";

export function AppShell({ activity, current, nav, workspace, newChat, connectionStatus, hasComposer, banner, header, children }: AppShellProps) {
  const { canWrite = false, serverForcesAsk = false, createMode } = workspace ?? {};
  const settingsPlace = current.id === "settings";
  const displaySettings = Boolean(workspace) || settingsPlace;
  const [sidebarWidth, setSidebarWidth] = useSidebarWidth();
  const [drawer, setDrawer] = useState(false);
  const liveRegion = useRef<HTMLSpanElement>(null);
  const [spoken, setSpoken] = useState("");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const settings = useSettings();
  const [narrow, setNarrow] = useState(() => matchMedia(DRAWER_MEDIA).matches);
  const menuButton = useRef<HTMLButtonElement>(null);
  const sidebar = useRef<HTMLElement>(null);
  // the drawer starts on its close button, never the search field: focusing a field opens a phone keyboard over the nav
  const drawerStart = useMemo(() => ({ get current() { return sidebar.current?.querySelector<HTMLElement>(".drawer-close") ?? null; } }), []);
  const settingsOpener = useRef<Element>(null);
  const paletteOpener = useRef<Element | null>(null);
  const shortcutsOpener = useRef<Element | null>(null);
  const requestFocus = useFocusAfterCommit();
  const { loading, query, clearSearch, catalog, pageEntries } = nav;
  const startNewChat = useCallback(() => {
    if (!newChat.available) return;
    setDrawer(false);
    newChat.run();
  }, [newChat]);
  const dismissDrawer = () => setDrawer(false);
  const closeDrawer = () => { requestFocus(() => restorableFocus(menuButton.current)); setDrawer(false); };
  const openSettings = (opener: Element | null) => {
    setSettingsOpen((open) => {
      if (!open) settingsOpener.current = opener;
      return true;
    });
  };
  const focusBack = (opener: { current: Element | null }) => requestFocus(() => {
    const target = restorableFocus(
      opener.current,
      drawer ? drawerStart.current : null,
      document.querySelector(".main-pane textarea[aria-label='message']"),
      menuButton.current,
    );
    opener.current = null;
    return target;
  });
  const closeSettings = () => {
    if (!settingsOpen) return;
    focusBack(settingsOpener);
    setSettingsOpen(false);
  };
  const activeElement = () => document.activeElement instanceof Element ? document.activeElement : null;
  const openPalette = () => { if (!paletteOpen) paletteOpener.current = activeElement(); setPaletteOpen(true); };
  const closePalette = () => { focusBack(paletteOpener); setPaletteOpen(false); };
  const openShortcuts = (opener: Element | null) => { if (!shortcutsOpen) shortcutsOpener.current = opener; setShortcutsOpen(true); };
  const closeShortcuts = () => { focusBack(shortcutsOpener); setShortcutsOpen(false); };

  useEffect(() => { const media = matchMedia(DRAWER_MEDIA); const changed = () => setNarrow(media.matches); media.addEventListener("change", changed); return () => media.removeEventListener("change", changed); }, []);
  useEffect(() => { if (!narrow) setDrawer(false); }, [narrow]);
  // the drawer opens with the open chat's row in view
  // only opening the drawer reveals the row: `nav` is a new object on every render, so it would scroll back on each one
  useEffect(() => { if (drawer) nav.revealCurrent(); }, [drawer]);
  useEffect(() => {
    const layers: Array<() => void> = [];
    if (query) layers.push(clearSearch);
    if (drawer) layers.push(closeDrawer);
    if (settingsOpen) layers.push(closeSettings);
    if (shortcutsOpen) layers.push(closeShortcuts);
    if (paletteOpen) layers.push(closePalette);
    const top = layers.at(-1);
    if (!top) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || (event.target instanceof Element && event.target.closest("[data-inline-rename], .page-chat-head[data-popup], .confirmation-bar"))) return;
      event.preventDefault();
      event.stopPropagation();
      top();
    };
    document.addEventListener("keydown", escape, true);
    return () => document.removeEventListener("keydown", escape, true);
  }, [drawer, query, settingsOpen, shortcutsOpen, paletteOpen]);
  useModalFocus(narrow && drawer, sidebar, drawerStart);
  useEffect(() => {
    // capture on window runs before the composer (CodeMirror vim too) sees app shortcuts.
    const key = (event: KeyboardEvent) => {
      if (!hasAppModifier(event) || event.altKey) return;
      const key = event.key.toLowerCase();
      if (!event.shiftKey && key === "k") {
        event.preventDefault();
        event.stopPropagation();
        if (paletteOpen) closePalette(); else openPalette();
      } else if (displaySettings && event.key === ",") {
        event.preventDefault();
        event.stopPropagation();
        const opener = paletteOpen ? paletteOpener.current : (document.activeElement instanceof Element ? document.activeElement : null);
        if (paletteOpen) closePalette();
        openSettings(opener);
      } else if (event.shiftKey && key === "o") {
        event.preventDefault();
        event.stopPropagation();
        startNewChat();
      } else if (createMode && event.key === ".") {
        event.preventDefault();
        event.stopPropagation();
        if (!loading) void createMode.toggle();
      }
    };
    addEventListener("keydown", key, true); return () => removeEventListener("keydown", key, true);
  }, [workspace, displaySettings, canWrite, loading, narrow, startNewChat, createMode, paletteOpen, drawer]);
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (isEditableTarget(event)) return;
      if (event.key === "/") {
        event.preventDefault();
        const search = restorableFocus(sidebar.current?.querySelector(".chat-search input") ?? null);
        if (search) search.focus(); else openPalette();
      }
      if (workspace && event.key === "?" && !event.defaultPrevented && !event.metaKey && !event.ctrlKey && !event.altKey) { event.preventDefault(); openShortcuts(activeElement()); }
    };
    addEventListener("keydown", key); return () => removeEventListener("keydown", key);
  }, [workspace, shortcutsOpen, paletteOpen]);

  const commands: PaletteEntry[] = [
    ...!newChat.available || newChat.pending ? [] : [{ id: "new-chat", label: "new chat", shortcut: modKey("⇧O"), run: startNewChat }],
    ...loading || !createMode?.available || createMode.pending ? [] : [{ id: "create-mode", label: "toggle create mode", shortcut: modKey("."), detail: createMode.enabled ? "on · this page" : "off · this page", run: () => void createMode.toggle() }],
    ...displaySettings ? [{ id: "display-settings", label: "display settings", shortcut: modKey(","), run: () => openSettings(paletteOpener.current) }] : [],
    ...workspace ? [
      { id: "vim", label: "toggle vim mode", detail: settings.vim ? "on" : "off", run: () => updateSettings({ vim: !settings.vim }) },
      { id: "shortcuts", label: "keyboard shortcuts", shortcut: "?", run: () => openShortcuts(paletteOpener.current) },
    ] : [],
  ];
  const receipt = activity.latestReceipt;
  const receiptHref = receipt ? surfaceHref(receipt.route) : "";
  // Go to this receipt's page before the acknowledgement re-renders the link with the next receipt.
  const openReceipt = () => { location.assign(receiptHref); activity.dismissReceipt(); };
  const showNavActivity = !narrow || drawer;
  const pending = activity.announcement;
  useEffect(() => {
    if (!pending) return;
    // The text is set, and the completion marked announced, only while a screen reader can reach the region.
    const speak = () => {
      if ((narrow && drawer) || !liveRegion.current || liveRegion.current.closest("[inert], [aria-hidden='true']") || document.querySelector("dialog[open]:modal")) return;
      setSpoken(pending);
      activity.markAnnounced();
    };
    speak();
    document.addEventListener("close", speak, true);
    return () => document.removeEventListener("close", speak, true);
  }, [pending, narrow, drawer]);
  // One in-flow slot under the route's bar: the chat header here, or the module/create/telemetry bar via ShellDock.
  // A module route's banner sits in that slot too, under its page header like every other route.
  const status = !showNavActivity && <BuildStatus activity={activity} current={current} className="build-status-main" />;
  const dock = (status || receipt) ? <div className="build-dock">
    {status}
    {receipt && <aside className="build-receipt" aria-label="build receipt">
      <span><strong title={titleOf(receipt.chat)}>{titleOf(receipt.chat)}</strong> finished{" ·\u00a0"}{receipt.route} is ready</span>
      <ButtonLink variant="primary" className="build-open" href={receiptHref} onClick={(event) => {
        // a new-tab or new-window click is the browser's: no acknowledgement
        if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        openReceipt();
      }} onKeyDown={(event) => { if (event.key === " ") { event.preventDefault(); openReceipt(); } }}>Open page</ButtonLink>
      <Button onClick={() => { activity.dismissReceipt(); document.querySelector<HTMLElement>(".main-pane")?.focus(); }}>Dismiss</Button>
    </aside>}
  </div> : null;
  return <div className={`app-shell ${drawer ? "drawer-open" : ""} ${loading ? "shell-loading" : ""}`} style={{ "--sidebar-width": `${sidebarWidth}px` } as CSSProperties}>
    <a className="skip-link" href="#message-composer" inert={narrow && drawer ? true : undefined} onClick={(event) => { event.preventDefault(); const composer = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="message"]'); if (composer) composer.focus(); else document.querySelector<HTMLElement>(".main-pane")?.focus(); }}>{hasComposer ? "skip to message" : "skip to main content"}</a>
    <button className="drawer-scrim" aria-label="close menu" hidden={!drawer} tabIndex={-1} onClick={closeDrawer} />
    <SurfaceNav current={current} sidebar={sidebar} narrow={narrow} drawer={drawer} onClose={closeDrawer} openPalette={openPalette} connectionStatus={connectionStatus} activity={showNavActivity ? activity : undefined}
      action={<button className="new-chat" aria-label="new chat" data-write-surface={WRITE_SURFACE.shellNewChat} disabled={!newChat.available} aria-disabled={newChat.pending || undefined} aria-busy={newChat.pending || undefined} title={newChat.pending ? "starting chat…" : !newChat.available ? "this tab is read-only; take control to create a chat" : undefined} onClick={startNewChat}><span aria-hidden="true"><NavIcon d="M8 3v10 M3 8h10" /></span><b>{newChat.pending ? "Starting…" : "New chat"}</b></button>}
      search={nav.searchControl(dismissDrawer)} counts={{ ...nav.counts, chats: nav.counts.chats && { ...nav.counts.chats, waiting: (nav.counts.chats.waiting ?? 0) + activity.needsYou } }} recent={nav.recent(dismissDrawer, activity.rows, activity.onScreen)} />
    {!narrow && <SidebarResizer width={sidebarWidth} onResize={setSidebarWidth} />}
    <main className="main-pane" tabIndex={-1} aria-hidden={narrow && drawer ? "true" : undefined} inert={narrow && drawer ? true : undefined}>
      {workspace && banner}
      <div className="shell-header">
        <button ref={menuButton} className="menu-button" aria-label="open menu" aria-controls="surface-sidebar" aria-expanded={drawer} onClick={() => setDrawer(true)}>☰</button>
        {header}
      </div>
      {workspace && dock}
      <ShellDock.Provider value={workspace ? null : <>{banner}{dock}</>}><PageChatCatalog.Provider value={{ ...catalog, builds: activity.rows, onScreen: activity.onScreen }}>{settingsPlace ? <DisplaySettings.Provider value={() => openSettings(activeElement())}>{children}</DisplaySettings.Provider> : children}</PageChatCatalog.Provider></ShellDock.Provider>
    </main>
    {/* outside main and the drawer, so it is never inert or aria-hidden */}
    <span ref={liveRegion} className="visually-hidden" role="status">{spoken}</span>
    {displaySettings && <SettingsDialog open={settingsOpen} onClose={closeSettings} serverForcesAsk={serverForcesAsk} canWrite={canWrite} />}
    {workspace && shortcutsOpen && <ShortcutsSheet onClose={closeShortcuts} />}
    {paletteOpen && <CommandPalette commands={commands} pages={pageEntries} searchChats={nav.searchChats(dismissDrawer)} onClose={closePalette} />}
  </div>;
}
