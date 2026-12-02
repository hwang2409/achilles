import { useLayoutEffect, useState, useSyncExternalStore } from "react";
import { createPortal, flushSync } from "react-dom";
import { Button } from "../layout/Button";
import type { Destination } from "../layout/destinations";
import { focusFirstVisible } from "../layout/focus";
import { TabMenu } from "../layout/ViewHeader";
import { paneDraft } from "../composer/composerOwner";
import type { OpenDestination } from "../layout/RouteLink";
import { createMode } from "./createMode";
import { PageHealth } from "./health/PageHealth";
import { HistoryPanel } from "./HistoryPanel";
import { InstructionsPanel } from "./InstructionsPanel";
import type { PageCatalogOwner } from "./pageCatalogOwner";
import type { PageDetail, PageDetailOwner } from "./pageDetailOwner";
import { PagePanel, PanelNote, useWrite } from "./PagePanel";
import { RenamePanel } from "./RenamePanel";

type Panel = "history" | "instructions" | "health" | "rename" | "archive";
const actions: [Panel, string][] = [["history", "History"], ["instructions", "Instructions"], ["health", "Health"], ["rename", "Rename"], ["archive", "Archive"]];

/** Archive hides the page from Pages and search; nothing is deleted, and Archived pages restores it. */
function ArchivePanel({ page, catalog, detail, close }: { page: PageDetail; catalog: PageCatalogOwner; detail: PageDetailOwner; close: () => void }) {
  const write = useWrite();
  return <PagePanel title={`Archive ${page.title}?`} close={close}>
    <p className="panel-hint">It leaves Pages and search. Its records, versions, and chats are kept, and you can restore it from Archived pages.</p>
    <div className="panel-actions">
      <PanelNote note={write.error ? { text: write.error, error: true } : null} />
      <Button className="btn" data-autofocus onClick={close}>Cancel</Button>
      <Button className="btn primary" aria-disabled={write.pending || undefined} onClick={() => void write.run(() => catalog.update(page.id, { archived: true }))
        .then((done) => { if (done) detail.reload(); })}>{write.pending ? "Archiving…" : "Archive page"}</Button>
    </div>
  </PagePanel>;
}

/**
 * A live page's tab menu: its own actions, then the actions every tab has. Each action opens one modal panel; closing
 * it returns focus to the menu button. Rendered once per place the tab menu shows (header, narrow bar), so ids differ.
 */
export function PageMenu({ id, item, close, page, detail, catalog, openHealth }: {
  id: string; item: Destination; close: OpenDestination; page: PageDetail; detail: PageDetailOwner; catalog: PageCatalogOwner; openHealth?: OpenDestination;
}) {
  const [panel, setPanel] = useState<Panel | null>(null);
  useLayoutEffect(() => {
    if (!openHealth) return;
    setPanel("health");
    // Consume on opening, so Back then Forward cannot replay a panel the operator already saw.
    openHealth(item);
  }, [item, openHealth]);
  const shut = () => {
    flushSync(() => setPanel(null));
    focusFirstVisible([document.querySelector(`[popovertarget="${CSS.escape(id)}"]`), document.querySelector('[popovertarget="page-menu"]')]);
  };
  const props = { page, catalog, detail, close: shut };
  // the app points the one create mode owner at the active page; the item shows once it has read this page's setting
  const mode = useSyncExternalStore(createMode.subscribe, createMode.getSnapshot);
  const on = mode.pageId === page.id ? mode.on : null;
  // Health offers "Ask page chat" only while this page's chat pane takes typing here (mounted, not an observer)
  const canAsk = useSyncExternalStore(paneDraft.subscribe, () => paneDraft.writable(page.id));
  const ask = (note: string) => {
    flushSync(() => setPanel(null));
    if (!paneDraft.add(page.id, note)) shut();
  };
  return <>
    <TabMenu id={id} item={item} close={close}>
      {on !== null && <Button className="row" aria-pressed={on} aria-disabled={mode.pending || undefined} title="Ctrl or Command+."
        onClick={() => void createMode.toggle()}><span className="t">Create mode</span><span className="m" aria-hidden="true">{mode.pending ? "…" : on ? "on" : "off"}</span></Button>}
      {actions.filter(([kind]) => kind !== "archive" || page.id !== "home").map(([kind, label]) =>
        <Button key={kind} className="row" onClick={() => { document.getElementById(id)?.hidePopover(); setPanel(kind); }}>{label}{kind === "rename" || kind === "archive" ? "…" : ""}</Button>)}
      <hr />
    </TabMenu>
    {panel === "history" && <HistoryPanel page={page} close={shut} changed={detail.reload} />}
    {panel === "instructions" && <InstructionsPanel pageId={page.id} close={shut} />}
    {/* The intent uses the narrow menu even on desktop, where the menu's header is hidden. */}
    {panel === "health" && createPortal(<PagePanel title="Health" close={shut} wide>
      <PageHealth pageId={page.id} ask={canAsk ? ask : undefined} />
    </PagePanel>, document.body)}
    {panel === "rename" && <RenamePanel noun="page" title={page.title} close={shut}
      save={async (title) => { await catalog.update(page.id, { title }); detail.reload(); }} />}
    {panel === "archive" && <ArchivePanel {...props} />}
  </>;
}
