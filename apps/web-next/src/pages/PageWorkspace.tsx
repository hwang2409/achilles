import { useEffect, useRef, useState, useSyncExternalStore, type Ref } from "react";
import { ChatPane } from "../chat/ChatWorkspace";
import { useActiveChat } from "../chat/useActiveChat";
import type { ActiveChatOwner, ActiveChatSnapshot } from "../chat/activeChatOwner";
import type { ComposerKeys } from "../composer/Composer";
import { Button } from "../layout/Button";
import type { Destination } from "../layout/destinations";
import { TabMenu, ViewHeader } from "../layout/Placeholders";
import type { OpenDestination } from "../layout/RouteLink";
import { ConnectionNotice, type ConnectionView } from "../layout/Status";
import { shellHeaders } from "../shell";
import type { Connection } from "../zeta/connection";
import { pageChatSession } from "./pageChat";
import type { PageDetail, PageDetailOwner } from "./pageDetailOwner";
import { PageFrameState } from "./PageFrameState";
import "./workspace.css";

export type PageChat = { owner: ActiveChatOwner; connection: Connection; view: ConnectionView; keys: ComposerKeys };

const noSubscribe = () => () => {};
/** What the page's chat has done that can publish a revision: its turn state and how many tools finished. */
function progress(store: Extract<ActiveChatSnapshot, { phase: "ready" }>["store"] | null) {
  if (!store) return "";
  const state = store.getState();
  const tools = state.outline.filter(({ id, kind }) => {
    const item = kind === "tool" ? store.getItem(id) : undefined;
    return item?.type === "tool" && !item.active;
  }).length;
  return `${state.turn}:${state.turns.length}:${tools}`;
}

/** The host-only page credential the frame bridge sends; the frame itself never sees it. */
function useCredential(pageId: string, attempt: number) {
  const [read, setRead] = useState<{ key: string; credential: string | null }>({ key: "", credential: null });
  const key = `${pageId}:${attempt}`;
  useEffect(() => {
    const work = new AbortController();
    fetch(`/api/pages/${encodeURIComponent(pageId)}/credential`, { headers: shellHeaders(), cache: "no-store", signal: work.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(`could not load page credential (${response.status})`);
        const { credential } = await response.json() as { credential?: unknown };
        if (typeof credential !== "string" || !credential) throw new Error("malformed page credential");
        setRead({ key, credential });
      })
      .catch(() => { if (!work.signal.aborted) setRead({ key, credential: null }); });
    return () => work.abort();
  }, [key]);
  return read.key === key ? read.credential === null ? "error" as const : read.credential : "loading" as const;
}

/**
 * One live page tab: the page frame as the canvas and the page's own chat at the side. The app's one active-chat owner
 * follows this page (the app selects it), so the pane shows a chat only once the owner answers for this page. Narrow
 * widths show one side at a time, chat first. The frame keeps its revision while the chat builds the next one.
 */
export function PageWorkspace({ item, page, phase, detail, chat, close, ref }: {
  item: Destination; page: PageDetail; phase: "loading" | "ready" | "error" | "missing" | "idle"; detail: PageDetailOwner;
  chat: PageChat; close: OpenDestination; ref?: Ref<HTMLElement>;
}) {
  const snapshot = useActiveChat(chat.owner);
  const [held, hold] = useState<string | null | undefined>(undefined);
  const sessionId = pageChatSession(snapshot, page.id, held);
  if (sessionId !== held) hold(sessionId);
  const [show, setShow] = useState<"chat" | "page">("chat");
  const [attempt, setAttempt] = useState(0);
  const credential = useCredential(page.id, attempt);

  // the page's chat store, only while it is this page's chat: its finished tools and turns may have built a revision
  const store = snapshot.phase === "ready" && snapshot.pageId === page.id ? snapshot.store : null;
  const done = useSyncExternalStore(store?.subscribe ?? noSubscribe, () => progress(store));
  const seen = useRef(done);
  useEffect(() => {
    if (seen.current === done) return;
    // the first read of a store is not news; a changed one reads the page again (its frame stays until the revision changes)
    const first = seen.current === "";
    seen.current = done;
    if (!first) detail.reload();
  }, [done]);
  const building = done.startsWith("running:");

  const reload = () => { setAttempt((value) => value + 1); detail.reload(); };
  const state = [building && "building", page.code && `revision ${page.code.version}`, page.failing_jobs && `${page.failing_jobs} failing`]
    .filter(Boolean).join(" · ");
  const frame = page.unsupported_format ? null
    : !page.code ? { status: "missing" as const, onReload: reload }
    : credential === "loading" ? { status: "loading" as const }
    : credential === "error" ? { status: "error" as const, onReload: reload }
    : { status: "ready" as const, onReload: reload, frame: { pageId: page.id, credential, revision: page.code.version } };

  return <div className="page-ws">
    <div className="page-switch" role="group" aria-label="Show">
      <Button aria-pressed={show === "chat"} onClick={() => setShow("chat")}>Chat</Button>
      <Button aria-pressed={show === "page"} onClick={() => setShow("page")}>Page</Button>
      {state && <span className="m">{state}</span>}
    </div>
    <div className="page-split" data-show={show}>
      <section className="pane" aria-label={page.title} ref={ref} tabIndex={-1}>
        <ViewHeader title={page.title} detail={state || undefined}>
          <TabMenu id="page-menu" item={item} close={close} />
        </ViewHeader>
        {phase === "error" && <div className="notice" role="alert"><p>Could not refresh this page.</p><Button className="btn" onClick={detail.reload}>Retry</Button></div>}
        {frame ? <PageFrameState key={attempt} {...frame} /> : <p className="page-frame-notice" role="status">{page.unsupported_format}</p>}
      </section>
      <aside className="pchat" aria-label="Page chat">
        <h2>page chat</h2>
        <ConnectionNotice connection={chat.connection} view={chat.view} />
        <ChatPane owner={chat.owner} connection={chat.connection} view={chat.view} keys={chat.keys} label="Change this page"
          pageId={sessionId === undefined ? null : page.id} sessionId={sessionId ?? null} adopt={(opened) => hold(opened.sessionId)} />
      </aside>
    </div>
  </div>;
}
