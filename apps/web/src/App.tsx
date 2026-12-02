import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import { Button } from "./layout/Button";
import { Icon } from "./layout/Icon";
import { Palette } from "./layout/Palette";
import { RouteLink } from "./layout/RouteLink";
import { Sidebar, Tabs } from "./layout/WorkspaceChrome";
import { Home, reopenable } from "./layout/Home";
import { TabMenu, ViewHeader } from "./layout/ViewHeader";
import { ConnectionNotice, connectionView, Status, useConnection } from "./layout/Status";
import { Settings } from "./settings/Settings";
import { useSettings } from "./settings/settingsStore";
import { archivedChats, chatIdOf, home, newChat, newPage, pageDestination, pageIdOf, settings, type Destination } from "./layout/destinations";
import { useWorkspace } from "./layout/useWorkspace";
import { focusFirstVisible } from "./layout/focus";
import { catalogRows, type ChatCatalogOwner } from "./chat/chatCatalogOwner";
import { ArchivedChats } from "./chat/ArchivedChats";
import { rowDestination, useChatCatalog } from "./chat/ChatTree";
import type { ActiveChatOwner } from "./chat/activeChatOwner";
import { ChatMenu } from "./chat/ChatMenu";
import { ChatWorkspace, NEW_CHAT_PAGE } from "./chat/ChatWorkspace";
import { useActiveChat } from "./chat/useActiveChat";
import { useChatRowSync } from "./chat/rowSync";
import { useChatNotifications } from "./notify";
import type { Connection } from "./zeta/connection";
import type { PageCatalogOwner } from "./pages/pageCatalogOwner";
import type { PageDetailOwner } from "./pages/pageDetailOwner";
import { PageMenu } from "./pages/PageMenu";
import { PageTab, usePages } from "./pages/PageTab";
import type { BuiltPage } from "./pages/buildActivity";
import { isBuild } from "./pages/buildOwner";
import { createMode } from "./pages/createMode";
import "./layout/tokens.css";
import "./layout/chrome.css";
import "./layout/workspace.css";

export function App({ catalog, pages, page, chat, connection }: {
  catalog: ChatCatalogOwner; pages: PageCatalogOwner; page: PageDetailOwner; chat: ActiveChatOwner; connection: Connection;
}) {
  const workspace = useWorkspace();
  const { list, archived, scopes } = useChatCatalog(catalog);
  const rows = useMemo(() => catalogRows(list.chats, scopes), [list.chats, scopes]);
  const archivedRows = useMemo(() => catalogRows(archived.chats, scopes), [archived.chats, scopes]);
  // the attention set: archive only hides a chat from Chats, so an archived chat's approval is still counted, checked, notified, and marks its page
  const watched = useMemo(() => [...list.chats, ...archived.chats], [list.chats, archived.chats]);
  useEffect(() => catalog.start(), [catalog]);
  const { active, retitle } = workspace;
  const { lists: pageLists, rows: liveRows, titles: pageTitles, page: openPage } = usePages(pages, page, active, watched);
  // open tabs follow renames: chat rows by path, and page rows and the open page's detail
  useEffect(() => retitle(new Map([...[...rows, ...archivedRows].map((row) => [rowDestination(row).path, row.title] as const), ...pageTitles])), [rows, archivedRows, pageTitles]);
  useEffect(() => { document.title = active === home ? "achilles" : `${active.title} · achilles`; }, [active]);
  const [sidebar, setSidebar] = useState(true);
  const [menu, setMenu] = useState(false);
  const [palette, setPalette] = useState(false);
  const opener = useRef<HTMLElement | null>(null);
  const paletteTriggers = [useRef<HTMLButtonElement>(null), useRef<HTMLButtonElement>(null)];
  const isChat = active.kind === "chat";
  const view = connectionView(useConnection(connection));
  const { enterSends, vim } = useSettings();
  const keys = { enterSends, vim };
  const chatState = useActiveChat(chat);
  const shownChat = useChatRowSync({ catalog, chat, snapshot: chatState, chats: watched, connection, reloadPages: pages.reload });
  useChatNotifications(watched, (item) => navigateToContent(item), shownChat);
  const chatId = chatIdOf(active);
  // shortcut: only loaded archived pages are searched, so an archived chat past them opens with no notice (a send still restores it); add a by-id read if that matters.
  const chatRow = list.chats.find((row) => row.session_id === chatId) ?? archived.chats.find((row) => row.session_id === chatId) ?? null;
  // another project's chat (a greyed row, or one zeta refused to open) is read-only here: its menu has no Rename
  const otherProject = rows.find((row) => row.sessionId === chatId)?.usable === false
    || (chatState.phase === "missing" && chatState.sessionId === chatId && !!chatState.otherProject);
  // one owner for the app: it follows the active tab, so an inactive chat tab holds no session in zeta. a new chat or a
  // new page holds none either: its first send creates one. a page tab holds its page's newest chat once the page reads as live.
  const newChatOpen = active.path === newChat.path || active.path === newPage.path;
  const pageId = pageIdOf(active);
  const livePage = openPage && openPage.id === pageId && !openPage.archived_at ? pageId : null;
  useEffect(() => chat.select(chatId !== null ? { sessionId: chatId } : newChatOpen ? { pageKey: NEW_CHAT_PAGE, fresh: true } : livePage ? { pageKey: livePage } : null), [chat, chatId, newChatOpen, livePage]);
  // the status bar and Home count the same approvals: the watched chats waiting for approval
  const approvals = [...rows, ...archivedRows].filter((row) => row.attention);
  const failing = pageLists.active.pages.filter((item) => item.failing_jobs > 0);
  const lastTabs = useMemo(() => reopenable(workspace.lastTabs, { list, rows }, pageLists), [workspace.lastTabs, list, rows, pageLists]);
  // create mode follows the active page; a chat, New page, or any other tab shows home's
  useEffect(() => createMode.select(pageId ?? NEW_CHAT_PAGE), [pageId]);
  const mode = useSyncExternalStore(createMode.subscribe, createMode.getSnapshot);
  const modeTitle = mode.title || (mode.pageId === NEW_CHAT_PAGE ? "Home" : "this page");
  const readOnly = chatState.phase === "ready" && (chatState.sessionId === chatId || chatState.pageId === livePage) && chatState.access !== "controller";
  const mainRef = useRef<HTMLElement>(null);
  // a page build chat shows its build receipt; this tab's own New page build is one before the catalog lists it
  const build = chatId !== null && (list.chats.some((row) => row.session_id === chatId && row.purpose === "page_build") || isBuild(chatId));
  const openBuilt = (built: BuiltPage) => { pages.reload(); navigate(pageDestination(built.id, built.title)); };
  // a new chat or new page tab becomes the chat its first send created
  const replaceTab = (from: Destination, to: Destination) => { workspace.replace(from, to); catalog.reload(); };

  // click passes its trigger (WebKit does not focus buttons on click); Ctrl+K passes the focused element.
  function showPalette(from: Element | null) {
    opener.current = from instanceof HTMLElement && from !== document.body ? from : null;
    createMode.reload(); // another tab may have changed it
    setPalette(true);
  }
  // restore focus synchronously: a frame later leaves BODY focused for anyone reading right after Escape.
  function hidePalette() {
    flushSync(() => setPalette(false));
    focusFirstVisible([opener.current, ...paletteTriggers.map((ref) => ref.current)]);
  }
  const clickPalette = (event: { currentTarget: Element }) => showPalette(event.currentTarget);
  function navigate(item: Destination) {
    workspace.open(item);
    if (menu) setMenu(false);
  }
  // after the palette or the narrow menu routes, focus goes to the content it opened, not back to the closed overlay
  function navigateToContent(item: Destination) {
    flushSync(() => navigate(item));
    mainRef.current?.focus();
  }

  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
      if (event.key === ".") {
        event.preventDefault();
        // a modal dialog (the palette, a page panel) owns the keys: the page behind it does not change
        if (document.querySelector("dialog[open]")) return;
        void createMode.toggle();
        return;
      }
      if (event.key.toLowerCase() !== "k") return;
      event.preventDefault();
      if (palette) hidePalette();
      else showPalette(document.activeElement);
    }
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [palette]);

  return <div className="app" data-sidebar={sidebar} data-menu={menu}>
    <header className="mobile-bar">
      <Button aria-label="Toggle workspace navigation" aria-expanded={menu} aria-controls="workspace-sidebar" onClick={() => setMenu(!menu)}><Icon name="menu" /></Button>
      <div className="mobile-title">{active.title}</div>
      <Button ref={paletteTriggers[0]} aria-label="Open command palette" onClick={clickPalette}><Icon name="search" /></Button>
      {livePage && openPage ? <PageMenu id="tab-menu-narrow" item={active} close={workspace.close} page={openPage} detail={page} catalog={pages} />
        : isChat ? <ChatMenu id="tab-menu-narrow" item={active} close={workspace.close} writable={!otherProject} archived={!!chatRow?.archived_at} />
        : pageId && <TabMenu id="tab-menu-narrow" item={active} close={workspace.close} />}
    </header>
    <nav className="ribbon" aria-label="Workspace shortcuts">
      <Button className="rb" aria-label="Toggle sidebar" title="Toggle sidebar" aria-expanded={sidebar} aria-controls="workspace-sidebar" onClick={() => setSidebar(!sidebar)}><Icon name="side" /></Button>
      <Button ref={paletteTriggers[1]} className="rb" aria-label="Open command palette" title="Open command palette (Ctrl or Command+K)" data-active={palette} onClick={clickPalette}><Icon name="search" /></Button>
      <RouteLink className="rb" item={newChat} open={navigate} title="New chat" aria-label="New chat"><Icon name="chatPlus" /></RouteLink>
      <RouteLink className="rb" item={newPage} open={navigate} title="New page" aria-label="New page"><Icon name="filePlus" /></RouteLink>
      <span className="grow" />
      <RouteLink className="rb" item={settings} open={navigate} title="Settings" aria-label="Settings" aria-current={active === settings ? "page" : undefined}><Icon name="sliders" /></RouteLink>
    </nav>
    <Sidebar active={active} open={menu ? navigateToContent : navigate} showPalette={clickPalette} chats={{ list, rows, archived, more: () => catalog.more("list"), reload: catalog.reload }}
      pages={{ list: pageLists.active, rows: liveRows, archived: pageLists.archived, more: () => pages.more("active"), reload: pages.reload }} />
    <Tabs active={active} tabs={workspace.tabs} open={menu ? navigateToContent : navigate} close={workspace.close} add={() => navigate(home)} />
    <main className="main" aria-label="achilles" ref={mainRef} tabIndex={-1}>
      {mode.error && <div className="notice" role="alert"><p>{mode.error}</p>
        <Button className="btn" aria-disabled={mode.pending || undefined} onClick={() => void createMode.toggle()}>{mode.pending ? "Retrying…" : "Retry"}</Button></div>}
      {active === home ? <><ViewHeader /><Home open={navigate} showPalette={clickPalette} approvals={approvals} failing={failing}
        notice={<ConnectionNotice connection={connection} view={view} />}
        reopen={lastTabs && { count: lastTabs.tabs.length, run: () => workspace.reopen(lastTabs.tabs, lastTabs.active) }} /></>
        : active === settings ? <Settings open={navigate} />
        : active === archivedChats ? <ArchivedChats catalog={catalog} open={navigate} />
        : isChat ? <ChatWorkspace item={active} close={workspace.close} replace={replaceTab} owner={chat} connection={connection} view={view} keys={keys} build={build ? openBuilt : undefined} writable={!otherProject} row={chatRow} />
        : <PageTab item={active} detail={page} catalog={pages} open={navigate} close={workspace.close} replace={replaceTab}
          openBuilt={openBuilt} chat={{ owner: chat, connection, view, keys }} />}
    </main>
    <Status view={view} readOnly={readOnly} approvals={approvals.length} mode={{ pageId: mode.pageId, on: mode.on, title: modeTitle, pending: mode.pending, toggle: () => void createMode.toggle() }} />
    {palette && <Palette catalog={catalog} pages={liveRows} findPages={pages.search} close={hidePalette} actions={mode.on === null ? [] : [{
      title: `Create mode: ${mode.on ? "on" : "off"} · ${modeTitle}`, meta: `turn ${mode.on ? "off" : "on"} · Ctrl/⌘ .`,
      run: () => { hidePalette(); void createMode.toggle(); },
    }]} open={(item) => {
      hidePalette();
      navigateToContent(item);
    }} />}
  </div>;
}
