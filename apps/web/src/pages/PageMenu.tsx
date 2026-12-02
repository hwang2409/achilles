import { useState, useSyncExternalStore, type FormEvent } from "react";
import { flushSync } from "react-dom";
import { Button } from "../layout/Button";
import type { Destination } from "../layout/destinations";
import { focusFirstVisible } from "../layout/focus";
import { TabMenu } from "../layout/ViewHeader";
import type { OpenDestination } from "../layout/RouteLink";
import { createMode } from "./createMode";
import { PageHealth } from "./health/PageHealth";
import { HistoryPanel } from "./HistoryPanel";
import { InstructionsPanel } from "./InstructionsPanel";
import type { PageCatalogOwner } from "./pageCatalogOwner";
import type { PageDetail, PageDetailOwner } from "./pageDetailOwner";
import { PagePanel, PanelNote } from "./PagePanel";

type Panel = "history" | "instructions" | "health" | "rename" | "archive";
const actions: [Panel, string][] = [["history", "History"], ["instructions", "Instructions"], ["health", "Health"], ["rename", "Rename"], ["archive", "Archive"]];
export const TITLE_MAX = 200;

/** One write that keeps its panel open with the server's reason when it fails. */
function useWrite() {
  const [state, setState] = useState<{ pending: boolean; error: string | null }>({ pending: false, error: null });
  return {
    ...state,
    async run(write: () => Promise<unknown>) {
      if (state.pending) return false;
      setState({ pending: true, error: null });
      try {
        await write();
        setState({ pending: false, error: null });
        return true;
      } catch (error) {
        setState({ pending: false, error: error instanceof Error ? error.message : String(error) });
        return false;
      }
    },
  };
}

/** A new title for the page: a blank or unchanged title is not sent. The tree and tab follow the lists and the detail. */
function RenamePanel({ page, catalog, detail, close }: { page: PageDetail; catalog: PageCatalogOwner; detail: PageDetailOwner; close: () => void }) {
  const [title, setTitle] = useState(page.title);
  const write = useWrite();
  const next = title.trim();
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!next) return;
    if (next === page.title) return close();
    void write.run(() => catalog.update(page.id, { title: next })).then((done) => {
      if (!done) return;
      detail.reload();
      close();
    });
  };
  return <PagePanel title="Rename page" close={close}>
    <form className="rename" onSubmit={submit}>
      <input data-autofocus aria-label="Page title" maxLength={TITLE_MAX} value={title} onChange={(event) => setTitle(event.target.value)}
        onFocus={(event) => event.currentTarget.select()} />
      <div className="panel-actions">
        <PanelNote note={write.error ? { text: write.error, error: true } : !next ? { text: "A page needs a title.", error: false } : null} />
        <Button className="btn" onClick={close}>Cancel</Button>
        <Button type="submit" className="btn primary" aria-disabled={write.pending || !next || undefined}>{write.pending ? "Renaming…" : "Rename"}</Button>
      </div>
    </form>
  </PagePanel>;
}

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
export function PageMenu({ id, item, close, page, detail, catalog }: {
  id: string; item: Destination; close: OpenDestination; page: PageDetail; detail: PageDetailOwner; catalog: PageCatalogOwner;
}) {
  const [panel, setPanel] = useState<Panel | null>(null);
  const shut = () => {
    flushSync(() => setPanel(null));
    focusFirstVisible([document.querySelector(`[popovertarget="${CSS.escape(id)}"]`)]);
  };
  const props = { page, catalog, detail, close: shut };
  // the app points the one create mode owner at the active page; the item shows once it has read this page's setting
  const mode = useSyncExternalStore(createMode.subscribe, createMode.getSnapshot);
  const on = mode.pageId === page.id ? mode.on : null;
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
    {panel === "health" && <PagePanel title="Health" close={shut} wide><PageHealth pageId={page.id} /></PagePanel>}
    {panel === "rename" && <RenamePanel {...props} />}
    {panel === "archive" && <ArchivePanel {...props} />}
  </>;
}
