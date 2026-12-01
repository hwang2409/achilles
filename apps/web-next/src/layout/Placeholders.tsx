import { useEffect, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { focusFirstVisible } from "./focus";
import { Button } from "./Button";
import { Icon } from "./Icon";
import { newChat, newPage, type Destination } from "./destinations";
import { RouteLink, type OpenDestination } from "./RouteLink";
import { createActiveChatOwner, type ActiveChatOwner } from "../chat/activeChatOwner";
import { ChatTranscript } from "../chat/ChatTranscript";
import { shellHeaders } from "../shell";
import { liveConnection } from "../zeta/live";

export function EmptyState({ open, showPalette }: { open: OpenDestination; showPalette: (event: { currentTarget: Element }) => void }) {
  return <section className="empty"><div className="box">
    <h1>No chat open</h1>
    <RouteLink className="empty-action" item={newChat} open={open}>New chat</RouteLink>
    <RouteLink className="empty-action" item={newPage} open={open}>New page</RouteLink>
    <Button className="empty-action" onClick={showPalette}>Go to chat, page, or command<kbd>⌘K</kbd></Button>
  </div></section>;
}

export function ViewHeader({ title, context, detail, children }: { title?: string; context?: string; detail?: string; children?: ReactNode }) {
  return <header className="vh">
    <div className="history">
      <Button className="ib" aria-label="Go back" onClick={() => history.back()}><Icon small name="left" /></Button>
      <Button className="ib" aria-label="Go forward" onClick={() => history.forward()}><Icon small name="right" /></Button>
    </div>
    {title && <h1>{context && <span>{context} / </span>}{title}</h1>}
    {(detail || children) && <div className="view-detail">{detail && <span>{detail}</span>}{children}</div>}
  </header>;
}

function Composer({ page = false }: { page?: boolean }) {
  return <div className="comp-wrap"><div className="comp" aria-label="Composer preview">
    <textarea aria-label={page ? "Change this page" : "Message zeta"} placeholder={page ? "Change this page" : "Message zeta"} disabled />
    <div className="comp-meta"><span>opus 4.5</span><span className="grow" />
      <Button className="ib" disabled aria-label="Attach file"><Icon small name="clip" /></Button>
      <Button className="ib" disabled aria-label="Send message"><Icon small name="up" /></Button>
    </div>
  </div></div>;
}

// rendered twice (chat header on desktop, mobile bar on narrow); CSS shows exactly one, so ids differ.
export function ChatMenu({ id, item, close }: { id: string; item: Destination; close: OpenDestination }) {
  return <>
    <Button className="ib" popoverTarget={id} aria-label="More chat actions" title="More chat actions"><Icon small name="more" /></Button>
    <div className="menu" id={id} popover="auto" aria-label="Chat actions">
      <Button className="row" onClick={() => {
        void navigator.clipboard?.writeText(location.href);
        document.getElementById(id)?.hidePopover();
      }}>Copy link</Button>
      <Button className="row" onClick={() => {
        document.getElementById(id)?.hidePopover();
        flushSync(() => close(item));
        focusFirstVisible([...document.querySelectorAll('.tabs [aria-current="page"], .tabs .add, .mobile-bar [aria-controls="workspace-sidebar"]')]);
      }}>Close tab</Button>
    </div>
  </>;
}

// shortcut: every chat tab shows the newest home chat until PR3d binds real chat rows to tabs
function LiveChat() {
  const [owner, setOwner] = useState<ActiveChatOwner | null>(null);
  useEffect(() => {
    const next = createActiveChatOwner(liveConnection(), { shellHeaders });
    next.select({ pageKey: "home" });
    setOwner(next);
    return () => next.dispose();
  }, []);
  return owner && <ChatTranscript owner={owner} connection={liveConnection()} />;
}

export function Chat({ item, close }: { item: Destination; close: OpenDestination }) {
  return <>
    <ViewHeader title={item.title} context="fulcrum">
      <ChatMenu id="chat-menu" item={item} close={close} />
    </ViewHeader>
    <LiveChat />
    <Composer />
  </>;
}

export function Page({ item }: { item: Destination }) {
  return <div className="split">
    <section className="pane" aria-label="Page preview">
      <ViewHeader title={item.title} context="personal" />
      <div className="pg"><h2>{item.title}</h2><p>No page content in this preview.</p>
      </div>
    </section>
    <aside className="pchat" aria-label="Page chat">
      <h2>page chat</h2>
      <div className="scroll"><div className="doc">
        <p>No messages in this preview.</p>
      </div></div>
      <Composer page />
    </aside>
  </div>;
}
