import { useState } from "react";
import { flushSync } from "react-dom";
import { Button } from "../layout/Button";
import { chatIdOf, type Destination } from "../layout/destinations";
import { focusFirstVisible } from "../layout/focus";
import type { OpenDestination } from "../layout/RouteLink";
import { TabMenu } from "../layout/ViewHeader";
import { PagePanel, PanelNote, useWrite } from "../pages/PagePanel";
import { RenamePanel } from "../pages/RenamePanel";
import { patchChat } from "../zeta/rowState";

type Panel = "rename" | "archive";

/** One chat row write; the lists and open tabs here and in other tabs follow its list reload. */
async function writeChat(sessionId: string, body: object) {
  const response = await patchChat(sessionId, body).catch(() => null);
  if (!response) throw new Error("Could not reach achilles. Try again.");
  if (!response.ok) throw new Error((await response.text().catch(() => "")) || `The chat did not change (${response.status}).`);
}
/** A user title: a later automatic name never replaces it. */
const renameChat = (sessionId: string, title: string) => writeChat(sessionId, { title, titled_by_user: true });
/** Archive or restore: the chat keeps its place in the list, and its zeta session is not touched. */
export const archiveChat = (sessionId: string, archived: boolean) => writeChat(sessionId, { archived });

function ArchivePanel({ sessionId, title, close }: { sessionId: string; title: string; close: () => void }) {
  const write = useWrite();
  return <PagePanel title={`Archive ${title}?`} close={close}>
    <p className="panel-hint">It leaves Chats and search. The chat is kept, and you can restore it from Archived chats.</p>
    <div className="panel-actions">
      <PanelNote note={write.error ? { text: write.error, error: true } : null} />
      <Button className="btn" data-autofocus onClick={close}>Cancel</Button>
      <Button className="btn primary" aria-disabled={write.pending || undefined} onClick={() => void write.run(() => archiveChat(sessionId, true))
        .then((done) => { if (done) close(); })}>{write.pending ? "Archiving…" : "Archive chat"}</Button>
    </div>
  </PagePanel>;
}

/**
 * A chat's tab menu: its own actions (only for a chat achilles can write: not a new chat, not another project's), then
 * the actions every tab has. An archived chat has no Archive: its tab offers Restore. Closing an action's panel returns
 * focus to the menu button. Ids differ per place it shows.
 */
export function ChatMenu({ id, item, close, writable, archived }: { id: string; item: Destination; close: OpenDestination; writable: boolean; archived: boolean }) {
  const [panel, setPanel] = useState<Panel | null>(null);
  const sessionId = chatIdOf(item);
  const shut = () => {
    flushSync(() => setPanel(null));
    focusFirstVisible([document.querySelector(`[popovertarget="${CSS.escape(id)}"]`)]);
  };
  const show = (kind: Panel) => { document.getElementById(id)?.hidePopover(); setPanel(kind); };
  return <>
    <TabMenu id={id} item={item} close={close}>
      {writable && sessionId && <>
        <Button className="row" onClick={() => show("rename")}>Rename…</Button>
        {!archived && <Button className="row" onClick={() => show("archive")}>Archive…</Button>}
        <hr />
      </>}
    </TabMenu>
    {panel === "rename" && sessionId && <RenamePanel noun="chat" title={item.title} close={shut} save={(title) => renameChat(sessionId, title)} />}
    {panel === "archive" && sessionId && <ArchivePanel sessionId={sessionId} title={item.title} close={shut} />}
  </>;
}
