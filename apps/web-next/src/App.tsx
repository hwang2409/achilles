import { useEffect, useRef, useState } from "react";
import { Button } from "./layout/Button";
import { Icon } from "./layout/Icon";
import { Palette } from "./layout/Palette";
import { RouteLink } from "./layout/RouteLink";
import { Sidebar, Status, Tabs } from "./layout/WorkspaceChrome";
import { Chat, EmptyState, Page, ViewHeader } from "./layout/Placeholders";
import { Settings, useTheme } from "./layout/Settings";
import { chats, home, pages, settings, type Destination } from "./layout/destinations";
import { useWorkspace } from "./layout/useWorkspace";
import "./layout/tokens.css";
import "./layout/chrome.css";
import "./layout/workspace.css";

export function App() {
  const workspace = useWorkspace();
  const { active } = workspace;
  const [theme, setTheme] = useTheme();
  const [sidebar, setSidebar] = useState(true);
  const [menu, setMenu] = useState(false);
  const [palette, setPalette] = useState(false);
  const opener = useRef<HTMLElement | null>(null);
  const menuTrigger = useRef<HTMLButtonElement>(null);
  const isChat = active.kind === "chat";

  function showPalette() {
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setPalette(true);
  }
  function hidePalette() {
    setPalette(false);
    requestAnimationFrame(() => {
      if (!opener.current?.getClientRects().length) menuTrigger.current?.focus();
      else opener.current.focus();
    });
  }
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
      else showPalette();
    }
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [palette]);

  return <div className="app" data-sidebar={sidebar} data-menu={menu}>
    <header className="mobile-bar">
      <Button ref={menuTrigger} aria-label="Toggle workspace navigation" aria-expanded={menu} aria-controls="workspace-sidebar" onClick={() => setMenu(!menu)}><Icon name="menu" /></Button>
      <div className="mobile-title">{active.title}{active === chats[0] && <span>fulcrum</span>}</div>
      <Button aria-label="Open command palette" onClick={showPalette}><Icon name="search" /></Button>
    </header>
    <nav className="ribbon" aria-label="Workspace shortcuts">
      <Button className="rb" aria-label="Toggle sidebar" title="Toggle sidebar" aria-expanded={sidebar} aria-controls="workspace-sidebar" onClick={() => setSidebar(!sidebar)}><Icon name="side" /></Button>
      <Button className="rb" aria-label="Open command palette" title="Open command palette (Ctrl or Command+K)" data-active={palette} onClick={showPalette}><Icon name="search" /></Button>
      <RouteLink className="rb" item={chats[0]} open={navigate} title="Open chats" aria-label="Open chats"><Icon name="chatPlus" /></RouteLink>
      <RouteLink className="rb" item={pages[0]} open={navigate} title="Open pages" aria-label="Open pages"><Icon name="filePlus" /></RouteLink>
      <span className="grow" />
      <RouteLink className="rb" item={settings} open={navigate} title="Settings" aria-label="Settings" aria-current={active === settings ? "page" : undefined}><Icon name="sliders" /></RouteLink>
    </nav>
    <Sidebar active={active} open={navigate} showPalette={showPalette} />
    <Tabs active={active} tabs={workspace.tabs} open={navigate} close={workspace.close} add={() => navigate(home)} />
    <main className="main" aria-label="achilles">
      {active === home ? <><ViewHeader /><EmptyState open={navigate} showPalette={showPalette} /></> : active === settings ? <Settings theme={theme} setTheme={setTheme} /> : isChat ? <Chat item={active} /> : <Page item={active} />}
    </main>
    <Status isChat={active === chats[0]} />
    {palette && <Palette close={hidePalette} open={(item) => {
      hidePalette();
      navigate(item);
    }} />}
  </div>;
}
