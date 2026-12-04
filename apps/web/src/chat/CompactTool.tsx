import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { GenericBody, ToolResultBlocks, useItem, useItemSelector, useRunStore, type ToolBodyProps } from "@fulcrum/react";
import { Icon } from "../layout/Icon";
import { ToolEvidence, pathName, toolPath } from "./ToolSummary";
import { groupToolStatus, toolRow, toolState, TOOL_STATUS, type ToolState } from "./toolRowState";
import { createToolGroups, toolGroupLabel, type GroupCall, type ToolGroupRow, type ToolGroups } from "./toolGroups";

const OpenTools = createContext<Set<string> | null>(null);
const SessionCwd = createContext<string | null>(null);
type GroupsHolder = { open: Set<string>; byStore: WeakMap<object, ToolGroups> };
const Groups = createContext<GroupsHolder | null>(null);

// Rows may remount during virtual scrolling or replay; disclosure belongs to the open chat. Every host of the tool rows
// renders this, so grouping adjacent calls lives here too.
export function ToolDisclosure({ sessionId, cwd = null, children }: { sessionId: string; cwd?: string | null; children: ReactNode }) {
  const open = useMemo(() => new Set<string>(), [sessionId]);
  const groups = useMemo<GroupsHolder>(() => ({ open: new Set(), byStore: new WeakMap() }), [sessionId]);
  return <OpenTools.Provider value={open}><Groups.Provider value={groups}><SessionCwd.Provider value={cwd}>{children}</SessionCwd.Provider></Groups.Provider></OpenTools.Provider>;
}

const noGroups = () => () => {};
function useToolGroups() {
  const holder = useContext(Groups);
  const store = useRunStore();
  if (!holder) return null;
  let groups = holder.byStore.get(store);
  if (!groups) holder.byStore.set(store, groups = createToolGroups(store, holder.open));
  return groups;
}

const withNotice = (text: string, notice: string) => `${text}${text && !text.endsWith("\n") ? "\n" : ""}${notice}`;
const humanBytes = (bytes: number) => bytes < 1024 ? `${bytes} bytes` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

// Match Fulcrum's sourceText (not exported by the pinned @fulcrum/react).
function readText(source: ToolBodyProps["output"]): string {
  const { omission, protocolTruncated } = source;
  let head = "", tail = "";
  for (const chunk of source.chunks()) {
    if (omission && chunk.start >= omission.end) tail += chunk.text;
    else head += chunk.text;
  }
  if (omission) {
    const bytes = humanBytes(omission.bytes);
    const notice = omission.whole && omission.reason === "run-cap"
      ? `output not kept (${bytes}) to save memory in this long run` : `${bytes} not kept`;
    const reset = head.includes("\u001b") ? "\u001b[0m" : "";
    head = withNotice(head, reset + notice) + (tail ? `\n${tail}` : "");
  }
  return protocolTruncated ? withNotice(head, "host did not provide the complete output") : head;
}

// fulcrum makes every virtual row a tab stop (arrow keys move between rows); a tool row's summary is already one, so
// its row keeps only the arrow-key focus. fulcrum sets tabindex again when a row it kept for focus comes back: watch it.
export function useOneTabStop<T extends HTMLElement>(shown: boolean, actionable = false) {
  const ref = useRef<T>(null);
  useLayoutEffect(() => {
    if (!shown) return;
    const row = ref.current?.closest<HTMLElement>("[data-virtual-id]");
    if (!row) return;
    const demote = () => { if (row.tabIndex !== -1) row.tabIndex = -1; };
    demote();
    const watch = new MutationObserver(demote);
    watch.observe(row, { attributes: true, attributeFilter: ["tabindex"] });
    // a row that shows its own content again (a settled steer, an opened group) is fulcrum's tab stop again
    return () => { watch.disconnect(); row.tabIndex = 0; };
  }, [shown, actionable]);
  return ref;
}

// The first virtual row owns the group header; closed members take no space except for failure causes.
export function CompactTool({ id }: { id: string }) {
  const groups = useToolGroups();
  const group: ToolGroupRow | undefined = useSyncExternalStore(groups?.subscribe ?? noGroups, () => groups?.row(id));
  const failed = useItemSelector(id, (item) => item?.type === "tool" && toolState(item) === "failed");
  const closed = !!group && !group.open;
  const hidden = closed && !failed;
  const ref = useOneTabStop<HTMLDivElement>(hidden && !group.members);
  const line = hidden ? null : <ToolLine id={id} grouped={!!group} closedGroup={closed} />;
  if (group?.members) return <><ToolGroupHead head={id} members={group.members} open={group.open} toggle={() => groups!.toggle(id)} />{line}</>;
  return line ?? <div ref={ref} data-part="row-empty" hidden />;
}

function ToolStatus({ state, label = TOOL_STATUS[state] }: { state: ToolState; label?: string }) {
  return <span data-part="tool-status" data-status={state}>
    {state === "running" ? <span className="tool-spinner" aria-hidden="true" />
      : state === "done" ? <Icon name="check" />
      : state === "failed" ? <Icon name="bang" />
      : state === "waiting" ? <Icon name="clock" /> : null}
    <span className="tool-status-label">{label}</span>
  </span>;
}

function ToolGroupHead({ head, members, open, toggle }: { head: string; members: readonly string[]; open: boolean; toggle(): void }) {
  const store = useRunStore();
  const ref = useOneTabStop<HTMLDetailsElement>(true);
  const [pointer, setPointer] = useState(false);
  const subscribe = useCallback((listener: () => void) => {
    const stops = members.map((id) => store.subscribe(id, listener));
    return () => { for (const stop of stops) stop(); };
  }, [store, members]);
  // A primitive snapshot keeps streamed output from re-rendering the head.
  const snapshot = useSyncExternalStore(subscribe, () => JSON.stringify(members.flatMap((id) => {
    const item = store.getItem(id);
    return item?.type === "tool" ? [[item.tool_call.name, toolState(item)]] : [];
  })));
  const calls = JSON.parse(snapshot) as [string, ToolState][];
  const states = calls.map(([, state]) => state);
  const { state, label } = groupToolStatus(states);
  const phrase = toolGroupLabel(calls.map(([name, state]): GroupCall =>
    state === "denied" || state === "stopped" || state === "not answered" ? { name, word: state } : name), states.includes("running"));
  return <details ref={ref} className="compact-tool" open={open} data-part="tool" data-kind="tool-group" data-id={head} data-group="head" data-state={state} data-pointer={pointer || undefined}>
    <summary data-part="tool-header" title={phrase} onClick={(event) => { event.preventDefault(); setPointer(event.detail > 0); toggle(); }}>
      <span className="tool-chevron"><Icon name="disclose" /></span>
      <span data-part="tool-phrase">{phrase}</span>
      <span className="tool-count"><span className="tool-sr">Tool calls: </span>{members.length}</span>
      <ToolStatus state={state} label={label} />
    </summary>
  </details>;
}

function ToolLine({ id, grouped, closedGroup }: { id: string; grouped: boolean; closedGroup: boolean }) {
  const choices = useContext(OpenTools);
  const cwd = useContext(SessionCwd);
  const store = useRunStore();
  const item = useItem(id);
  const tool = item?.type === "tool" ? item : undefined;
  const waiting = useSyncExternalStore(tool?.active ? store.subscribeOutline : noGroups, () => {
    if (!tool?.active) return false;
    const approvalId = store.getState().toolApprovals[tool.tool_call.id];
    const approval = approvalId ? store.getItem(approvalId) : undefined;
    return approval?.type === "approval" && !approval.ended;
  });
  const path = tool && toolPath(tool);
  const basename = path && pathName(path);
  const duplicate = useSyncExternalStore(path ? store.subscribeOutline : noGroups, () => !!path && store.getOutlineSnapshot().items.some((entry) => {
    if (entry.kind !== "tool" || entry.id === id) return false;
    const other = store.getItem(entry.id);
    const otherPath = other?.type === "tool" && toolPath(other);
    return otherPath && otherPath !== path && pathName(otherPath) === basename;
  }));
  const row = tool && toolRow(tool, cwd, waiting);
  const actionable = !!row?.hasBody && !closedGroup;
  const ref = useOneTabStop<HTMLElement>(actionable || closedGroup, actionable);
  const [open, setOpen] = useState(() => choices?.has(id) ?? false);
  const [opened, setOpened] = useState(open);
  const [pointer, setPointer] = useState(false);
  if (!row || !tool) return null;
  const { phrase, bodyState: state, detail, summary, family } = row;
  const props = { className: "compact-tool", "data-part": "tool", "data-kind": "tool", "data-id": id,
    "data-group": grouped ? "member" : undefined, "data-tool": row.name, "data-tool-view": tool.view?.kind, "data-state": row.state };
  const object = path ? duplicate ? `${basename} · ${path.slice(0, path.lastIndexOf("/") + 1) || "./"}` : basename : phrase.object;
  const evidence = tool.view?.kind === "shell" || (tool.view?.kind === "edit" && Boolean(tool.view.diff.retainedBytes || tool.view.diff.omission));
  const header = <>
    <span className="tool-family" role="img" aria-label={family[1]}><Icon name={family[0]} /></span>
    <span data-part="tool-phrase"><b>{phrase.verb}</b>{object && <> <span data-part="tool-object" data-code={phrase.code || path ? "" : undefined} data-path={path ? "" : undefined} title={path} aria-label={path}>{object}</span></>}</span>
    <ToolStatus state={row.state} />
    <span data-part="tool-duration">{row.duration}</span>
    {actionable && <span className="tool-chevron"><Icon name="disclose" /></span>}
  </>;
  const cause = row.error && (!open || !actionable) && <span className="compact-tool-error" title={row.error}>{row.error}</span>;
  if (!actionable) return <div {...props} ref={(el) => { ref.current = el; }}><div data-part="tool-header" title={path || summary || undefined}>{header}{cause}</div></div>;
  return <details {...props} ref={(el) => { ref.current = el; }} open={open} data-pointer={pointer || undefined}>
    <summary data-part="tool-header" title={path || summary || undefined} onClick={(event) => {
      event.preventDefault();
      setPointer(event.detail > 0);
      if (open) choices?.delete(id); else choices?.add(id);
      if (!open) setOpened(true);
      setOpen(!open);
    }}>{header}{cause}</summary>
    {opened && <div data-part="tool-body" data-evidence-body={evidence || undefined}>
      {!evidence && (path || detail) && <p data-part="tool-detail"><span data-part="tool-argument">{path || detail}</span></p>}
      {tool.view?.kind !== "shell" && tool.output.omission && !tool.output.omission.whole && <p data-part="tool-gap" data-cut="">{tool.output.omission.bytes} bytes not kept from the middle of this output</p>}
      <ToolEvidence item={tool} output={tool.output} state={state} />
      {tool.result?.finalContent && <section data-part="tool-final-result" aria-label="final result"><span data-part="block-label">final result</span><GenericBody item={tool} output={tool.result.finalContent} state={state} /></section>}
      {tool.result?.blocks?.length ? <ToolResultBlocks id={id} blocks={tool.result.blocks.map((block) => block.text ? { ...block.metadata, text: readText(block.text) } : block.metadata)} /> : null}
    </div>}
  </details>;
}
