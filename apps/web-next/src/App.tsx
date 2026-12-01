import { useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { Button } from "./layout/Button";
import { Icon } from "./layout/Icon";
import { Palette } from "./layout/Palette";
import { RouteLink } from "./layout/RouteLink";
import { Sidebar, Status, Tabs } from "./layout/WorkspaceChrome";
import { Chat, ChatMenu, EmptyState, ViewHeader } from "./layout/Placeholders";
import { Settings, useTheme } from "./layout/Settings";
import { home, newChat, newPage, settings, type Destination } from "./layout/destinations";
import { useWorkspace } from "./layout/useWorkspace";
import { focusFirstVisible } from "./layout/focus";
import { catalogRows, type ChatCatalogOwner } from "./chat/chatCatalogOwner";
import { rowDestination, useChatCatalog } from "./chat/ChatTree";
import type { PageCatalogOwner } from "./pages/pageCatalogOwner";
import type { PageDetailOwner } from "./pages/pageDetailOwner";
import { PageTab, usePages } from "./pages/PageTab";
import "./layout/tokens.css";
import "./layout/chrome.css";
import "./layout/workspace.css";

export function App({ catalog, pages, page }: { catalog: ChatCatalogOwner; pages: PageCatalogOwner; page: PageDetailOwner }) {
  const workspace = useWorkspace();
  const { list, scopes } = useChatCatalog(catalog);
  const rows = useMemo(() => catalogRows(list.chats, scopes), [list.chats, scopes]);
  useEffect(() => catalog.start(), [catalog]);
  const { active, retitle } = workspace;
  const { lists: pageLists, rows: liveRows, titles: pageTitles } = usePages(pages, page, active, list.chats);
  // open tabs follow renames: chat rows by path, and page rows and the open page's detail
  useEffect(() => retitle(new Map([...rows.map((row) => [rowDestination(row).path, row.title] as const), ...pageTitles])), [rows, pageTitles]);
  const [theme, setTheme] = useTheme();
  const [sidebar, setSidebar] = useState(true);
  const [menu, setMenu] = useState(false);
  const [palette, setPalette] = useState(false);
  const opener = useRef<HTMLElement | null>(null);
  const menuTrigger = useRef<HTMLButtonElement>(null);
  const paletteTriggers = [useRef<HTMLButtonElement>(null), useRef<HTMLButtonElement>(null)];
  const isChat = active.kind === "chat";

  // click passes its trigger (WebKit does not focus buttons on click); Ctrl+K passes the focused element.
  function showPalette(from: Element | null) {
    opener.current = from instanceof HTMLElement && from !== document.body ? from : null;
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
    if (menu) {
      setMenu(false);
      menuTrigger.current?.focus();
    }
  }

  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== "k") return;
      event.preventDefault();
      if (palette) hidePalette();
      else showPalette(document.activeElement);
    }
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [palette]);

  return <div className="app" data-sidebar={sidebar} data-menu={menu}>
    <header className="mobile-bar">
      <Button ref={menuTrigger} aria-label="Toggle workspace navigation" aria-expanded={menu} aria-controls="workspace-sidebar" onClick={() => setMenu(!menu)}><Icon name="menu" /></Button>
      <div className="mobile-title">{active.title}{isChat && <span>fulcrum</span>}</div>
      <Button ref={paletteTriggers[0]} aria-label="Open command palette" onClick={clickPalette}><Icon name="search" /></Button>
      {isChat && <ChatMenu id="chat-menu-narrow" item={active} close={workspace.close} />}
    </header>
    <nav className="ribbon" aria-label="Workspace shortcuts">
      <Button className="rb" aria-label="Toggle sidebar" title="Toggle sidebar" aria-expanded={sidebar} aria-controls="workspace-sidebar" onClick={() => setSidebar(!sidebar)}><Icon name="side" /></Button>
      <Button ref={paletteTriggers[1]} className="rb" aria-label="Open command palette" title="Open command palette (Ctrl or Command+K)" data-active={palette} onClick={clickPalette}><Icon name="search" /></Button>
      <RouteLink className="rb" item={newChat} open={navigate} title="New chat" aria-label="New chat"><Icon name="chatPlus" /></RouteLink>
      <RouteLink className="rb" item={newPage} open={navigate} title="New page" aria-label="New page"><Icon name="filePlus" /></RouteLink>
      <span className="grow" />
      <RouteLink className="rb" item={settings} open={navigate} title="Settings" aria-label="Settings" aria-current={active === settings ? "page" : undefined}><Icon name="sliders" /></RouteLink>
    </nav>
    <Sidebar active={active} open={navigate} showPalette={clickPalette} chats={{ list, rows, more: catalog.more, reload: catalog.reload }}
      pages={{ list: pageLists.active, rows: liveRows, archived: pageLists.archived, more: () => pages.more("active"), reload: pages.reload }} />
    <Tabs active={active} tabs={workspace.tabs} open={navigate} close={workspace.close} add={() => navigate(home)} />
    <main className="main" aria-label="achilles">
      {active === home ? <><ViewHeader /><EmptyState open={navigate} showPalette={clickPalette} /></> : active === settings ? <Settings theme={theme} setTheme={setTheme} /> : isChat ? <Chat item={active} close={workspace.close} />
        : <PageTab item={active} detail={page} catalog={pages} open={navigate} close={workspace.close} />}
    </main>
    <Status isChat={isChat} />
    {palette && <Palette catalog={catalog} pages={liveRows} close={hidePalette} open={(item) => {
      hidePalette();
      navigate(item);
    }} />}
  </div>;
}
