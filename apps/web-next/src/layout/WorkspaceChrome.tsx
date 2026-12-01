import { useState, type ComponentProps } from "react";
import { Button } from "./Button";
import { Icon } from "./Icon";
import { RouteLink, type OpenDestination } from "./RouteLink";
import { newChat, newPage, pages, settings, type Destination } from "./destinations";
import { ChatTree } from "../chat/ChatTree";

type Chats = Omit<ComponentProps<typeof ChatTree>, "active" | "open" | "hidden">;
export function Sidebar({ active, open, showPalette, chats }: { active: Destination; open: OpenDestination; showPalette: (event: { currentTarget: Element }) => void; chats: Chats }) {
  const [closed, setClosed] = useState({ chat: active.kind === "page", page: false });
  function toggle(kind: "chat" | "page") {
    setClosed((value) => ({ ...value, [kind]: !value[kind] }));
  }

  const visiblePages = closed.chat ? pages : pages.slice(0, 8);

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
          <Icon small name={closed.page ? "right" : "down"} />Pages<span className="n">{pages.length}</span>
        </Button>
        <ul id="sidebar-page" hidden={closed.page} aria-label="Pages">
          {visiblePages.map((item) => <li key={item.path}>
            <RouteLink item={item} open={open} className="row" title={item.title} aria-current={item.path === active.path ? "page" : undefined}>
              <span className="t">{item.title}</span>{item.meta && <span className="m">{item.meta}</span>}
            </RouteLink>
          </li>)}
          {visiblePages.length < pages.length && <li><Button className="row" onClick={() => setClosed({ chat: true, page: false })}>{pages.length - visiblePages.length} more</Button></li>}
        </ul>
      </div>
      <RouteLink className="row narrow-settings" item={settings} open={open}><Icon small name="sliders" />Settings</RouteLink>
    </nav>
  </aside>;
}

export function Tabs({ active, tabs, open, close, add }: {
  active: Destination; tabs: Destination[]; open: OpenDestination; close: OpenDestination; add: () => void;
}) {
  return <nav className="tabs" aria-label="Open tabs">
    <h2 className="grp tabs-label">Open tabs<span className="n">{tabs.length}</span></h2>
    <ul>{tabs.map((item) => <li className="tab" data-active={item.path === active.path} key={item.path}>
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

export function Status({ isChat }: { isChat: boolean }) {
  return <footer className="status" aria-label="Example workspace status">
    <span>Preview</span><span className="grow" />
    {isChat && <span className="context">Context 38%</span>}
    <span className="agents">1 agent running</span><span className="attention">1 approval</span>
  </footer>;
}
