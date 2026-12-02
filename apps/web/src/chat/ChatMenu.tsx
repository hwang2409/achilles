import { useState } from "react";
import { flushSync } from "react-dom";
import { Button } from "../layout/Button";
import { chatIdOf, type Destination } from "../layout/destinations";
import { focusFirstVisible } from "../layout/focus";
import type { OpenDestination } from "../layout/RouteLink";
import { TabMenu } from "../layout/ViewHeader";
import { RenamePanel } from "../pages/RenamePanel";
import { patchChat } from "../zeta/rowState";

type Panel = "rename";

/** A user title: a later automatic name never replaces it. The lists and open tabs follow the write's list reload. */
async function renameChat(sessionId: string, title: string) {
  const response = await patchChat(sessionId, { title, titled_by_user: true }).catch(() => null);
  if (!response) throw new Error("Could not reach achilles. Try again.");
  if (!response.ok) throw new Error((await response.text().catch(() => "")) || `The chat did not change (${response.status}).`);
}

/**
 * A chat's tab menu: its own actions (only for a chat achilles can write: not a new chat, not another project's), then
 * the actions every tab has. Closing an action's panel returns focus to the menu button. Ids differ per place it shows.
 */
export function ChatMenu({ id, item, close, writable }: { id: string; item: Destination; close: OpenDestination; writable: boolean }) {
  const [panel, setPanel] = useState<Panel | null>(null);
  const sessionId = chatIdOf(item);
  const shut = () => {
    flushSync(() => setPanel(null));
    focusFirstVisible([document.querySelector(`[popovertarget="${CSS.escape(id)}"]`)]);
  };
  const show = (kind: Panel) => { document.getElementById(id)?.hidePopover(); setPanel(kind); };
  return <>
    <TabMenu id={id} item={item} close={close}>
      {writable && sessionId && <><Button className="row" onClick={() => show("rename")}>Rename…</Button><hr /></>}
    </TabMenu>
    {panel === "rename" && sessionId && <RenamePanel noun="chat" title={item.title} close={shut} save={(title) => renameChat(sessionId, title)} />}
  </>;
}
