import { useEffect, useLayoutEffect, useRef, useState, type ComponentProps } from "react";
import { Button } from "./Button";
import { Icon } from "./Icon";
import { RouteLink, type OpenDestination } from "./RouteLink";
import { chatIdOf, newChat, newPage, pageIdOf, settings, type Destination } from "./destinations";
import { ChatTree } from "../chat/ChatTree";
import { PageTree } from "../pages/PageTree";

type Chats = Omit<ComponentProps<typeof ChatTree>, "active" | "open" | "hidden">;
type Pages = Omit<ComponentProps<typeof PageTree>, "active" | "open" | "hidden">;
export function Sidebar({ active, open, showPalette, chats, pages }: {
  active: Destination; open: OpenDestination; showPalette: (event: { currentTarget: Element }) => void; chats: Chats; pages: Pages;
}) {
  const [closed, setClosed] = useState({ chat: false, page: false });
  // the active chat or page shows in its group: opening one expands the group it lives in
  useEffect(() => {
    const kind = chatIdOf(active) !== null ? "chat" : pageIdOf(active) !== null ? "page" : null;
    if (kind) setClosed((value) => value[kind] ? { ...value, [kind]: false } : value);
  }, [active.path]);
  function toggle(kind: "chat" | "page") {
    setClosed((value) => ({ ...value, [kind]: !value[kind] }));
  }

  return <aside className="side" id="workspace-sidebar" aria-label="Workspace sidebar">
    <div className="side-tools">
      <RouteLink className="ib" item={newChat} open={open} aria-label="New chat" title="New chat"><Icon small name="chatPlus" /></RouteLink>
      <RouteLink className="ib" item={newPage} open={open} aria-label="New page" title="New page"><Icon small name="filePlus" /></RouteLink>
      <span className="grow" />
      <Button className="ib" onClick={showPalette} aria-label="Search workspace" title="Search workspace"><Icon small name="search" /></Button>
      <Button className="ib" onClick={() => {
        const collapse = !closed.chat || !closed.page;
        setClosed({ chat: collapse, page: collapse });
      }} aria-label="Toggle all groups" title="Toggle all groups"><Icon small name="fold" /></Button>
    </div>
    <nav className="tree" aria-label="Chats and pages">
      <div className="group">
        <Button className="grp" aria-expanded={!closed.chat} aria-controls="sidebar-chat" onClick={() => toggle("chat")}>
          <Icon small name={closed.chat ? "right" : "down"} />Chats{(chats.rows.length > 0 || chats.list.phase === "ready") && <span className="n">{chats.rows.length}{chats.list.next ? "+" : ""}</span>}
        </Button>
        <ChatTree {...chats} active={active} open={open} hidden={closed.chat} />
      </div>
      <div className="group">
        <Button className="grp" aria-expanded={!closed.page} aria-controls="sidebar-page" onClick={() => toggle("page")}>
          <Icon small name={closed.page ? "right" : "down"} />Pages{(pages.rows.length > 0 || pages.list.phase === "ready") && <span className="n">{pages.rows.length}{pages.list.next ? "+" : ""}</span>}
        </Button>
        <PageTree {...pages} active={active} open={open} hidden={closed.page} />
      </div>
      <RouteLink className="row narrow-settings" item={settings} open={open}><Icon small name="sliders" />Settings</RouteLink>
    </nav>
  </aside>;
}

export function Tabs({ active, tabs, open, close, add }: {
  active: Destination; tabs: Destination[]; open: OpenDestination; close: OpenDestination; add: () => void;
}) {
  const strip = useRef<HTMLUListElement>(null);
  // the active tab scrolls fully into view in the strip only (scrollIntoView would also scroll the app)
  useLayoutEffect(() => {
    const list = strip.current, tab = list?.querySelector('[data-active="true"]');
    if (!list || !tab) return;
    const box = list.getBoundingClientRect(), item = tab.getBoundingClientRect();
    if (item.left < box.left) list.scrollLeft -= box.left - item.left;
    else if (item.right > box.right) list.scrollLeft += item.right - box.right;
  }, [active.path, tabs.length]);
  return <nav className="tabs" aria-label="Open tabs">
    <h2 className="grp tabs-label">Open tabs<span className="n">{tabs.length}</span></h2>
    {/* a vertical wheel scrolls the strip sideways: a mouse without a horizontal wheel reaches every tab */}
    <ul ref={strip} onWheel={(event) => { if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) event.currentTarget.scrollLeft += event.deltaY; }}>{tabs.map((item) => <li className="tab" data-active={item.path === active.path} key={item.path}>
      <RouteLink item={item} open={open} title={item.title} aria-current={item.path === active.path ? "page" : undefined}>
        <span className="t">{item.title}</span>
      </RouteLink>
      <Button className="tab-close" aria-label={`Close ${item.title}`} onClick={(event) => {
        const tab = event.currentTarget.closest("li");
        const sibling = tab?.previousElementSibling ?? tab?.nextElementSibling;
        (sibling?.querySelector("a") ?? event.currentTarget.closest("nav")?.querySelector<HTMLButtonElement>(".add"))?.focus();
        close(item);
      }}><Icon name="x" small /></Button>
    </li>)}</ul>
    <Button className="add" onClick={add} aria-label="New tab" title="New tab"><Icon name="plus" small /></Button>
  </nav>;
}
