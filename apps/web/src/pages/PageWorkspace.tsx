import { useEffect, useRef, useState, type Ref } from "react";
import { flushSync } from "react-dom";
import { ChatPane } from "../chat/ChatWorkspace";
import { useActiveChat } from "../chat/useActiveChat";
import type { ActiveChatOwner } from "../chat/activeChatOwner";
import type { ComposerKeys } from "../composer/Composer";
import { paneDraft } from "../composer/composerOwner";
import { Button } from "../layout/Button";
import type { Destination } from "../layout/destinations";
import { ViewHeader } from "../layout/ViewHeader";
import type { OpenDestination } from "../layout/RouteLink";
import { ConnectionNotice, type ConnectionView } from "../layout/Status";
import type { Connection } from "../zeta/connection";
import type { PageCatalogOwner } from "./pageCatalogOwner";
import { pageChatSession } from "./pageChat";
import { PageMenu } from "./PageMenu";
import type { PageDetail, PageDetailOwner } from "./pageDetailOwner";
import { PageCanvas, usePageBuilding } from "./PageCanvas";
import "./workspace.css";

export type PageChat = { owner: ActiveChatOwner; connection: Connection; view: ConnectionView; keys: ComposerKeys };

/**
 * One live page tab: the page frame as the canvas and the page's own chat at the side. The app's one active-chat owner
 * follows this page (the app selects it), so the pane shows a chat only once the owner answers for this page. Narrow
 * widths show one side at a time, chat first. The frame keeps its revision while the chat builds the next one.
 */
export function PageWorkspace({ item, page, phase, detail, catalog, chat, close, ref }: {
  item: Destination; page: PageDetail; phase: "loading" | "ready" | "error" | "missing" | "idle"; detail: PageDetailOwner;
  catalog: PageCatalogOwner; chat: PageChat; close: OpenDestination; ref?: Ref<HTMLElement>;
}) {
  const snapshot = useActiveChat(chat.owner);
  const [held, hold] = useState<string | null | undefined>(undefined);
  const sessionId = pageChatSession(snapshot, page.id, held);
  if (sessionId !== held) hold(sessionId);
  const [show, setShow] = useState<"chat" | "page">("chat");
  const building = usePageBuilding(snapshot, page.id, detail);
  const parts = [building && "building", page.code && `revision ${page.code.version}`, page.failing_jobs && `${page.failing_jobs} failing`]
    .filter(Boolean).join(" · ");
  const state = parts.charAt(0).toUpperCase() + parts.slice(1);
  // a note from Health went into this page's chat draft: show the chat (narrow) and put the caret at the end of the box
  const pane = useRef<HTMLElement>(null);
  useEffect(() => paneDraft.onNote((noted) => {
    if (noted !== page.id) return;
    flushSync(() => setShow("chat"));
    const box = pane.current?.querySelector<HTMLElement>(".comp textarea, .comp .cm-content");
    box?.focus();
    if (box instanceof HTMLTextAreaElement) box.setSelectionRange(box.value.length, box.value.length);
  }), [page.id]);

  return <div className="page-ws">
    <div className="page-switch" role="group" aria-label="Show">
      <Button aria-pressed={show === "chat"} onClick={() => setShow("chat")}>Chat</Button>
      <Button aria-pressed={show === "page"} onClick={() => setShow("page")}>Page</Button>
      {state && <span className="m">{state}</span>}
    </div>
    <div className="page-split" data-show={show}>
      <section className="pane" aria-label={page.title} ref={ref} tabIndex={-1}>
        <ViewHeader title={page.title} detail={state || undefined}>
          <PageMenu id="page-menu" item={item} close={close} page={page} detail={detail} catalog={catalog} />
        </ViewHeader>
        {phase === "error" && <div className="notice" role="alert"><p>Could not refresh this page.</p><Button className="btn" onClick={detail.reload}>Retry</Button></div>}
        <PageCanvas page={page} detail={detail} />
      </section>
      <aside className="pchat" aria-label="Page chat" ref={pane}>
        <h2>Page chat</h2>
        <ConnectionNotice connection={chat.connection} view={chat.view} />
        <ChatPane owner={chat.owner} connection={chat.connection} view={chat.view} keys={chat.keys} label="Change this page" fromPane
          pageId={sessionId === undefined ? null : page.id} sessionId={sessionId ?? null} adopt={(opened) => hold(opened.sessionId)} />
      </aside>
    </div>
  </div>;
}
