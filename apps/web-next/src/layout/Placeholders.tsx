import type { ReactNode } from "react";
import { flushSync } from "react-dom";
import { focusFirstVisible } from "./focus";
import { Button } from "./Button";
import { Icon } from "./Icon";
import { newChat, newPage, pageDestination, type Destination } from "./destinations";
import type { CatalogRow } from "../chat/chatCatalogOwner";
import { rowDestination } from "../chat/ChatTree";
import { pageTitle, type ApiPage } from "../pages/pageCatalogOwner";
import { RouteLink, type OpenDestination } from "./RouteLink";

/** Home: the three ways to start, then only what waits on you that achilles knows for sure (no guessed questions). */
export function EmptyState({ open, showPalette, approvals, failing, notice }: {
  open: OpenDestination; showPalette: (event: { currentTarget: Element }) => void;
  approvals: readonly CatalogRow[]; failing: readonly ApiPage[]; notice: ReactNode;
}) {
  const count = approvals.length + failing.length;
  return <section className="empty"><div className="box">
    <h1>No chat open</h1>
    <RouteLink className="empty-action" item={newChat} open={open}>New chat</RouteLink>
    <RouteLink className="empty-action" item={newPage} open={open}>New page</RouteLink>
    <Button className="empty-action" onClick={showPalette}>Go to chat, page, or command<kbd>⌘K</kbd></Button>
    {notice}
    {count > 0 && <section className="waiting" aria-labelledby="waiting-title">
      <h2 id="waiting-title">Waiting on you<span className="n">{count}</span></h2>
      <ul>
        {approvals.map((row) => <li key={row.sessionId}><RouteLink className="wait" item={rowDestination(row)} open={open}>
          <span className="attention">approval</span><span className="t">{row.title}</span>{row.twin && <span className="m">{row.twin}</span>}
        </RouteLink></li>)}
        {failing.map((page) => <li key={page.id}><RouteLink className="wait" item={pageDestination(page.id, pageTitle(page))} open={open}>
          <span>failed</span><span className="t">{pageTitle(page)}</span><span className="m">{page.failing_jobs} failing {page.failing_jobs === 1 ? "job" : "jobs"}</span>
        </RouteLink></li>)}
      </ul>
    </section>}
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
