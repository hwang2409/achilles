import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode, type RefObject } from "react";
import { createRunStore } from "@fulcrum/core";
import type { TimelineViewport } from "@fulcrum/react";
import { fromZetaHistory, type ZetaClient } from "@fulcrum/zeta";
import { ReadOnlyTranscript } from "../chat/ReadOnlyTranscript";
import { Button } from "../surface/Button";
import { projectReads, readProjects } from "../projects/reads";
import { formatAgo } from "../telemetry/format";
import { EnumListbox } from "../page/EnumListbox";
import { chatHref, timeLabel, type Chat } from "../surface/AgentNavAdapter";
import { ModuleState, ShellDockSlot } from "../surface/ModuleState";
import { surfaceHref } from "../surface/routes";
import { createSessionsReader, readError, ReadLimit, TranscriptMissing, type AttentionItem, type Collection, type SessionRow, type SessionsReader, type Transcript } from "./reads";
import { sessionOwned } from "../chat/continuation";
import { WRITE_SURFACE } from "../writeSurfaces";
import { pendingApprovals } from "../zeta/approvals";
import { toolPhrase } from "../chat/toolPhrase";
import "./sessions.css";

type ContinueSession = (id: string, signal: AbortSignal) => Promise<string | null>;

const stamp = (time: number) => new Date(time).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" });
const short = (id: string) => id.length > 10 ? id.slice(0, 8) + "…" : id;
type View = "detail" | "attention";
const views: readonly string[] = ["attention"];
const href = (id?: string, view: View = "detail") => surfaceHref(`/sessions${id ? `/${encodeURIComponent(id)}` : ""}${view === "detail" ? "" : `/${view}`}`);
function selection() {
  const [, , id, sub, ...extra] = location.pathname.split("/");
  // the transcript used to be its own view; old links land on the session page, which shows it
  if (sub === "transcript" && !extra.length) history.replaceState(history.state, "", location.pathname.replace(/\/transcript$/, "") + location.search);
  const view: View = sub && views.includes(sub) ? sub as View : "detail";
  try { return { id: id ? decodeURIComponent(id) : undefined, view, invalid: !!extra.length || (!!sub && sub !== "transcript" && !views.includes(sub)) }; }
  catch { return { id: undefined, view: "detail" as View, invalid: true }; }
}

function useRead<T>(load: ((signal: AbortSignal) => Promise<T>) | undefined, interval = 0) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<unknown>();
  const [refreshing, setRefreshing] = useState(!!load);
  const [version, refresh] = useState(0);
  useEffect(() => {
    if (!load) { setRefreshing(false); return; }
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const run = async () => {
      setRefreshing(true);
      try {
        const result = await load(signal);
        if (!signal.aborted) { setData(result); setError(undefined); }
      } catch (e) {
        if (!signal.aborted) setError(e);
      } finally {
        if (!signal.aborted) {
          setRefreshing(false);
          if (interval) timer = setTimeout(() => { if (!document.hidden) void run(); else scheduleVisible(); }, interval);
        }
      }
    };
    const scheduleVisible = () => document.addEventListener("visibilitychange", onVisible);
    const onVisible = () => {
      if (document.hidden) return;
      document.removeEventListener("visibilitychange", onVisible);
      void run();
    };
    void run();
    return () => { controller.abort(); clearTimeout(timer); document.removeEventListener("visibilitychange", onVisible); };
  }, [load, interval, version]);
  return { data, error, refreshing, refresh: () => refresh((n) => n + 1) };
}

// never-sent achilles chats, hidden here as in the sidebar; a failed read hides nothing
async function loadUnsent(signal: AbortSignal) {
  try {
    const response = await fetch("/api/chats/unsent", { cache: "no-store", signal });
    const ids: unknown = response.ok ? (await response.json()).session_ids : undefined;
    return new Set(Array.isArray(ids) ? ids.filter((one): one is string => typeof one === "string") : []);
  } catch { return new Set<string>(); }
}

const stateWords: Record<SessionRow["status"], string> = { running: "Working", approval: "Needs you", idle: "Idle", failed: "Stopped with an error", unknown: "Unknown" };
// zeta reports "unknown" for a session an idle or busy tui or serve process holds; it cannot see that turn
const stateWord = (state: SessionRow["status"], held: boolean) => state === "unknown" && held ? "Open in another window" : stateWords[state];
function StateTag({ state, held }: { state: SessionRow["status"]; held: boolean }) {
  if (state === "unknown" && held) return <span className="sessions-state" data-status="elsewhere" title="held by another zeta process (tui or serve)">{stateWord(state, held)}</span>;
  return <span className="sessions-state" data-status={state}>{stateWord(state, held)}</span>;
}

// a first message often starts with markdown ("# Orchestrate", "> quote", "**bold**"); a title shows the words only.
// "__" stays: it is more often a name (`__init__`) than bold
export const plainTitle = (title: string) => title.replace(/^\s*(?:(?:#{1,6}|>|[-*+]|\d+[.)])\s+)+/, "").replace(/\*\*|`/g, "").trim() || title;

type ProjectNames = ReadonlyMap<string, string>;
// shortcut: reads at most 20 pages of projects; a later project shows as "Unknown project" until zeta pages faster
async function readProjectNames(client: ZetaClient, signal: AbortSignal): Promise<ProjectNames> {
  const names = new Map<string, string>();
  let cursor: string | null = null;
  for (let page = 0; page < 20; page++) {
    const result = await readProjects(client, cursor, { signal });
    for (const row of result.rows) names.set(row.id, row.name);
    if (!(cursor = result.nextCursor)) break;
  }
  return names;
}
/** the plain project label: never the raw `p_…` id; undefined while names load */
const projectLabel = (project: SessionRow["project"], names: ProjectNames | undefined) =>
  project === null ? "No project" : project === undefined || !names ? undefined : names.get(project) ?? "Unknown project";
const startedAt = new Intl.DateTimeFormat([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

export function SessionsModule({ client, connecting, retry, newChat, chats, continueSession, advertised }: {
  client: ZetaClient | null; connecting: boolean; retry: () => void; newChat: () => void; chats: readonly Chat[]; continueSession: ContinueSession;
  /** which request methods zeta advertised; tests inject it, the app uses the negotiated hello */
  advertised?: (method: string) => boolean;
}) {
  const reader = useMemo(() => client ? createSessionsReader(client, advertised) : undefined, [client, advertised]);
  const { data, error, refreshing, refresh } = useRead(reader?.catalog, 30000);
  const unsent = useRead(loadUnsent, 30000).data;
  const names = useRead(useMemo(() => client && projectReads(client) ? (signal: AbortSignal) => readProjectNames(client, signal) : undefined, [client])).data;
  const [{ id, view, invalid }, setSelection] = useState(selection);
  const rowRefs = useRef(new Map<string, HTMLAnchorElement>());
  const search = useRef<HTMLInputElement>(null);
  const detail = useRef<HTMLElement>(null);
  const restore = useRef<string | undefined>(undefined);
  const focus = useRef(false);
  useEffect(() => {
    const onPop = () => { focus.current = true; setSelection(selection()); };
    addEventListener("popstate", onPop);
    return () => removeEventListener("popstate", onPop);
  }, []);
  const follow = (event: MouseEvent<HTMLAnchorElement>, url: string) => {
    if (event.button !== 0 || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey || event.defaultPrevented) return;
    event.preventDefault();
    if (url === location.pathname + location.search) return;
    history.pushState(null, "", url);
    focus.current = true;
    setSelection(selection());
  };
  useLayoutEffect(() => {
    if (focus.current) {
      focus.current = false;
      if (id) detail.current?.querySelector<HTMLAnchorElement>(".sessions-back")?.focus();
      else (restore.current && rowRefs.current.get(restore.current) || search.current)?.focus();
    }
    if (id) restore.current = id;
  }, [id, view]);

  const rows = data?.items ?? [];
  const row = rows.find((one) => one.id === id);
  const owned = new Set(chats.map((chat) => chat.session_id));
  return <section className="module-frame sessions-frame">
    <header className="sessions-head ui-page-header">
      <h1>Sessions</h1>
      <button type="button" className="sessions-new ui-button" onClick={newChat} disabled={!client}>New chat</button>
    </header>
    <ShellDockSlot />
    {!data ? <div className="module-body">
      {!client ? connecting ? <ModuleState kind="loading" title="connecting to zeta" /> : <ModuleState kind="offline" title="could not connect to zeta" detail="retrying automatically" action={{ label: "retry now", run: retry }} />
        : error && !refreshing ? <ModuleState kind="failed" title="could not load sessions" detail={readError(error)} action={{ label: "retry now", run: refresh }} />
        : <ModuleState kind="loading" title="loading sessions" />}
    </div> : <>
      {!client && <p className="sessions-notice" role="status">zeta is offline · showing data from {stamp(data.reportedAt)} <button type="button" onClick={retry}>retry now</button></p>}
      <div className="sessions-split" data-detail={!!id || invalid}>
        <SessionCatalog result={{ data, error, refreshing, refresh }} online={!!client} id={id} owned={owned} unsent={unsent} names={names} search={search} rowRefs={rowRefs} follow={follow} />
        <DetailPane id={id} row={row} view={view} invalid={invalid} complete={data.complete} reader={reader} names={names}
          chat={row && chats.find((chat) => chat.session_id === row.id)} detail={detail} follow={follow} continueSession={continueSession} />
      </div>
    </>}
  </section>;
}

type Follow = (event: MouseEvent<HTMLAnchorElement>, url: string) => void;
type CatalogResult = ReturnType<typeof useRead<Awaited<ReturnType<SessionsReader["catalog"]>>>>;
function SessionCatalog({ result, online, id, owned, unsent, names, search, rowRefs, follow }: {
  result: CatalogResult & { data: NonNullable<CatalogResult["data"]> }; online: boolean; id?: string; owned: Set<string>; unsent?: Set<string>; names?: ProjectNames;
  search: RefObject<HTMLInputElement | null>; rowRefs: RefObject<Map<string, HTMLAnchorElement>>; follow: Follow;
}) {
  const { data, error, refreshing, refresh } = result;
  const rows = data.items.filter((one) => one.id === id || !!one.preview || !unsent?.has(one.id));
  const [query, setQuery] = useState("");
  const [projectFilter, setProject] = useState("any");
  const [statusFilter, setStatus] = useState("any");
  const projectName = (value: SessionRow["project"]) => projectLabel(value, names);
  const projects = [...new Set(rows.map((one) => projectName(one.project)).filter((p): p is string => p !== undefined))].sort();
  const states = [...new Set(rows.filter((one) => one.state).map((one) => stateWord(one.status, one.inUse)))].sort();
  const filter = query.trim().toLowerCase();
  const shown = rows.filter((one) => (!filter || one.title.toLowerCase().includes(filter) || one.preview?.toLowerCase().includes(filter) || one.id.toLowerCase() === filter) &&
    (projectFilter === "any" || projectName(one.project) === projectFilter) &&
    (statusFilter === "any" || stateWord(one.status, one.inUse) === statusFilter));
  return <section className="sessions-catalog" aria-label="session catalog">
    <div className="sessions-filters">
      <input ref={search} type="search" aria-label="search sessions by title, first message or id" placeholder="⌕ title, first message or id" value={query} onChange={(event) => setQuery(event.target.value)} />
      <div>
        {!!projects.length && <EnumListbox label="project" value={projectFilter} options={["any", ...projects]} onChange={setProject} />}
        {!!states.length && <EnumListbox label="state" value={statusFilter} options={["any", ...states]} onChange={setStatus} />}
        <button type="button" disabled={!online || refreshing} onClick={refresh}>refresh now</button>
      </div>
    </div>
    {online && (refreshing || !!error) && <p className="sessions-notice" role="status">{refreshing ? "refreshing…" : `showing data from ${stamp(data.reportedAt)} · refresh failed · ${readError(error)}`}</p>}
    {data.warnings.map((warning) => <p key={warning} className="sessions-notice" role="status">{data.staleState !== undefined ? `showing state from ${stamp(data.staleState)} · refresh failed · ` : ""}{warning}</p>)}
    {data.omitted > 0 && <p className="sessions-notice" role="status">{data.omitted} malformed {data.omitted === 1 ? "row" : "rows"} omitted</p>}
    {!shown.length ? <ModuleState kind="empty" title={rows.length ? "no matching sessions" : data.complete ? "no sessions yet" : "no sessions in this view"}
      detail={rows.length ? "search for a title, first message or full id, or clear the filters." : data.complete ? "sessions appear here after zeta saves them." : "the catalog is incomplete."}
      action={rows.length ? { label: "clear filters", run: () => { setQuery(""); setProject("any"); setStatus("any"); search.current?.focus(); } } : undefined} /> : <>
      <div className="sessions-row sessions-labels" aria-hidden="true"><span>session</span><span>from</span><span>state</span><span>last</span></div>
      <ul className="sessions-rows">{shown.map((one) => <li key={one.id}>
        <a className="sessions-row" ref={(node) => { if (node) rowRefs.current.set(one.id, node); else rowRefs.current.delete(one.id); }}
          href={href(one.id)} aria-current={one.id === id ? "page" : undefined} onClick={(event) => follow(event, href(one.id))}>
          <span><strong title={one.title}>{plainTitle(one.title)}</strong><small>{!!one.state?.attention && <><span className="sessions-row-attention">{one.state.attention} open<span className="sessions-visually-hidden">
            {one.state.attention === 1 ? " decision" : " decisions"}</span></span> · </>}{projectName(one.project)}</small></span>
          <span>{owned.has(one.id) ? "achilles" : ""}</span><StateTag state={one.status} held={one.inUse} />
          <span>{one.updated && <time dateTime={one.updated}>{timeLabel(one.updated)}</time>}</span>
        </a>
      </li>)}</ul>
    </>}
  </section>;
}

function DetailPane({ id, row, view, invalid, complete, reader, names, chat, detail, follow, continueSession }: {
  id?: string; row?: SessionRow; view: View; invalid: boolean; complete: boolean; reader?: SessionsReader; names?: ProjectNames;
  chat?: Chat; detail: RefObject<HTMLElement | null>; follow: Follow; continueSession: ContinueSession;
}) {
  const back = view === "detail" ? href() : href(id);
  return <section className="sessions-detail" ref={detail} tabIndex={-1} aria-label={view === "detail" ? "session detail" : `session ${view}`}>
    {(id || invalid) && <a className="sessions-back" href={back} onClick={(event) => follow(event, back)}>
      {view === "detail" ? "← Sessions" : "← Chat"}
    </a>}
    {invalid ? <ModuleState kind="failed" title="invalid session link" /> : row ? <SessionDetail key={row.id} row={row} reader={reader} view={view} names={names}
      chat={chat} follow={follow} continueSession={continueSession} /> : id ? <ModuleState kind="empty" title="session not in this catalog" detail={complete ? "it may have been removed." : "the catalog is incomplete."} />
      : <ModuleState kind="empty" title="select a session" />}
  </section>;
}

function SessionDetail({ row, reader, view, names, chat, follow, continueSession }: {
  row: SessionRow; reader?: SessionsReader; view: View; names?: ProjectNames; chat?: Chat; follow: Follow; continueSession: ContinueSession;
}) {
  const [open, setOpen] = useState(false);
  const agents = useCollection(reader, row, "agents");
  const tasks = useCollection(reader, row, "background_tasks");
  const transcript = useTranscript(reader, row);
  const resume = useContinue(row, !!reader, continueSession);
  const snapshot = [agents.data, tasks.data].filter((data) => !!data).sort((a, b) => b.reportedAt - a.reportedAt)[0]?.state ?? row.state;
  const state = snapshot?.status ?? "unknown";
  const meta = [projectLabel(row.project, names), row.created && `started ${startedAt.format(new Date(row.created))}`,
    row.updated && `last active ${formatAgo(Date.parse(row.updated) * 1e6)}`].filter(Boolean);
  return <>
    <div className="sessions-title"><h2 title={row.title}>{plainTitle(row.title)}</h2>
      <p>{meta.map((part) => `${part} · `)}<StateTag state={state} held={row.inUse} /></p>
      {/* what is waiting on the user is what is going on: never behind Details */}
      {view !== "attention" && <NeedsYou row={row} approval={state === "approval"} open={snapshot?.attention ?? 0} transcript={transcript} reader={reader} chat={chat} follow={follow} />}</div>
    <ContinueAction resume={resume}>
      <Button aria-expanded={open} aria-controls="sessions-details" onClick={() => setOpen(!open)}>Details</Button>
      {reader && view !== "attention" && <Button disabled={transcript.refreshing} onClick={transcript.latest}>Refresh</Button>}
    </ContinueAction>
    {open && <SessionFacts row={row} reader={reader} snapshot={snapshot} agents={agents} tasks={tasks} transcript={transcript} chat={chat} follow={follow} />}
    {view === "attention" ? <SessionAttention row={row} reader={reader} chat={chat} /> : <SessionTranscript row={row} reader={reader} transcript={transcript} resume={resume} />}
  </>;
}

/** One line on what waits on the user: a pending approval, open attention items, or both; nothing when neither. */
function NeedsYou({ row, approval, open, transcript, reader, chat, follow }: {
  row: SessionRow; approval: boolean; open: number; transcript: TranscriptRead; reader?: SessionsReader; chat?: Chat; follow: Follow;
}) {
  if (!approval && !open) return null;
  // zeta's state names no tool: the pending call is the read transcript's open approval, when it has one
  const ask = approval ? pendingApprovals(transcript.store)[0]?.request.tool_call as { name?: string; arguments?: unknown } | undefined : undefined;
  const link = href(row.id, "attention");
  return <p className="sessions-needs">Needs you: {approval && (ask?.name ? `Approve “${toolPhrase(ask.name, ask.arguments)}”` : "Approve a tool call")}
    {approval && !!open && " · "}
    {/* offline or an older zeta: the cached count stays, without a link to a list that cannot load */}
    {!!open && (reader?.attention ? <a className="sessions-attention-link" href={link} onClick={(event) => follow(event, link)}>{open} open · Review</a> : `${open} open`)}
    {/* only the chat that holds the session can answer an approval */}
    {approval && chat && <> · <a className="sessions-attention-link" href={chatHref(chat)}>Open in chat</a></>}</p>;
}

/** The technical facts behind the Details toggle: ids, paths, counts, and read problems. */
function SessionFacts({ row, reader, snapshot, agents, tasks, transcript, chat, follow }: {
  row: SessionRow; reader?: SessionsReader; snapshot: SessionRow["state"]; agents: CollectionResult; tasks: CollectionResult;
  transcript: TranscriptRead; chat?: Chat; follow: Follow;
}) {
  const [copied, setCopied] = useState("");
  const attentionHref = href(row.id, "attention");
  const malformed = (transcript.data?.omitted ?? 0) + (agents.data?.omitted ?? 0) + (tasks.data?.omitted ?? 0);
  const fields = ([
    ["Session id", <><code title={row.id}>{short(row.id)}</code> <button className="sessions-copy" type="button" onClick={async () => {
      try { await navigator.clipboard.writeText(row.id); setCopied("Copied"); } catch { setCopied("Could not copy"); }
    }}>Copy</button><span role="status">{copied}</span></>],
    ["Project id", row.project || undefined], ["Parent session", row.parent || undefined],
    ["Model", [row.model, row.provider].filter(Boolean).join(" · ") || undefined], ["Profile", snapshot?.profile], ["Working directory", row.cwd],
    ["Child agents", <CollectionList result={agents} count={snapshot?.children} link={(item) => surfaceHref(`/agents/${encodeURIComponent(row.id)}/${encodeURIComponent(item.id)}`)} />],
    // zeta lists and cancels a task only for the tab that holds its chat (run_work), never from this page
    ["Background tasks", <CollectionList result={tasks} count={snapshot?.tasks}
      footer={chat && tasks.data?.items.some((item) => item.status === "running") && <a className="sessions-attention-link" href={chatHref(chat)}>Open the chat to cancel</a>} />],
    ["Attention", snapshot?.attention ? reader?.attention
      ? <a className="sessions-attention-link" href={attentionHref} onClick={(event) => follow(event, attentionHref)}>{snapshot.attention} open</a> : `${snapshot.attention} open` : undefined],
    ["Transcript read at", transcript.data && stamp(transcript.data.reportedAt)],
    ["Transcript error", transcript.error ? readError(transcript.error) : undefined],
    ["Malformed rows", malformed ? `${malformed} omitted` : undefined],
  ] as const satisfies readonly (readonly [string, ReactNode])[]).filter(([, value]) => value !== undefined);
  return <dl className="sessions-fields" id="sessions-details">
    {fields.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
  </dl>;
}

/** why "Continue in chat" cannot run now, or null when it can */
const continueBlock = (row: SessionRow, online: boolean) => row.parent != null
  ? "This is a sub-agent's chat. Open its parent chat to continue."
  : row.inUse && !row.resident ? sessionOwned : !online ? "Connect to zeta to continue this chat." : null;

// one continue attempt per session page: the action row and an unreadable chat's next step share it
function useContinue(row: SessionRow, online: boolean, run: ContinueSession) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const attempt = useRef<AbortController | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => () => attempt.current?.abort(), []);
  const reason = pending ? "Opening this chat…" : continueBlock(row, online);
  const start = async () => {
    if (reason || attempt.current) return;
    const current = new AbortController();
    attempt.current = current;
    setPending(true);
    setError(null);
    const failure = await run(row.id, current.signal);
    if (current.signal.aborted || !failure) return;
    attempt.current = null;
    setPending(false);
    setError(failure);
    button.current?.focus();
  };
  return { pending, error, reason, start, button };
}
type Continue = ReturnType<typeof useContinue>;

function ContinueAction({ resume: { pending, error, reason, start, button }, children }: { resume: Continue; children?: ReactNode }) {
  return <div className="sessions-continue">
    <div className="sessions-actions">
      <Button ref={button} variant="primary" data-write-surface={WRITE_SURFACE.sessionsContinue}
        disabled={!!reason && !pending} aria-disabled={pending || undefined} aria-describedby={reason || error ? "sessions-continue-status" : undefined}
        onClick={() => void start()}>{pending ? "Continuing…" : "Continue in chat"}</Button>
      {children}
    </div>
    <p className="sessions-help" id="sessions-continue-status" role="status">{reason ?? error}</p>
  </div>;
}

function useCollection(reader: SessionsReader | undefined, row: SessionRow, kind: Collection) {
  const load = useMemo(() => reader ? (signal: AbortSignal) => reader.collection(row.id, kind, signal) : undefined, [reader, row.id, kind]);
  return useRead(load, row.status === "running" || row.status === "approval" ? 5000 : 30000);
}
type CollectionResult = ReturnType<typeof useCollection>;
type CollectionItem = NonNullable<CollectionResult["data"]>["items"][number];

function CollectionList({ result, count, link, footer }: { result: CollectionResult; count?: number; link?: (item: CollectionItem) => string; footer?: ReactNode }) {
  const { data, refreshing, error, refresh } = result;
  return <>
    {data ? `${data.items.length}${data.complete ? "" : " loaded"}` : count ?? (refreshing ? "Loading…" : "")}
    {!!error && <p role="status">{data && `showing data from ${stamp(data.reportedAt)} · refresh failed · `}{readError(error)} {!(error instanceof ReadLimit) && <button type="button" onClick={refresh}>Retry</button>}</p>}
    {!!data?.items.length && <ul className="sessions-collection">{data.items.map((item) => {
      const text = `${item.label ?? "unnamed"} · ${item.status}`;
      return <li key={item.id} title={item.id}>{link ? <a className="sessions-attention-link" href={link(item)}>{text}</a> : text}</li>;
    })}</ul>}
    {footer && <p>{footer}</p>}
  </>;
}

function useTranscript(reader: SessionsReader | undefined, row: SessionRow) {
  const [previous, setPrevious] = useState<Transcript>();
  const load = useMemo(() => reader ? (signal: AbortSignal) => reader.transcript(row, previous, signal) : undefined, [reader, row.id, row.project, previous]);
  const read = useRead(load);
  const store = useMemo(() => {
    const projection = createRunStore();
    if (read.data) for (const event of fromZetaHistory(read.data.rows)) projection.dispatch(event);
    return projection;
  }, [read.data]);
  useEffect(() => () => store.dispose(), [store]);
  // a page of earlier messages makes a new store: it opens where the reader was, at the oldest message shown before
  const anchor = useRef<TimelineViewport>(undefined);
  const more = () => {
    anchor.current = read.data?.next?.kind === "forward" ? undefined : { anchorId: store.getOutline()[0]?.id, offset: 0, following: false };
    if (previous === read.data) read.refresh(); else setPrevious(read.data);
  };
  const latest = () => { anchor.current = undefined; if (previous) setPrevious(undefined); else read.refresh(); };
  return { ...read, store, anchor: anchor.current, more, latest };
}
type TranscriptRead = ReturnType<typeof useTranscript>;

// replace with U7e's CHAT_UNREADABLE_* export when it merges
const CHAT_UNREADABLE_TITLE = "This chat can't be opened here.";
const CHAT_UNREADABLE_DETAIL = "Zeta lists this chat but could not read its messages here.";

function SessionTranscript({ row, reader, transcript, resume }: { row: SessionRow; reader?: SessionsReader; transcript: TranscriptRead; resume: Continue }) {
  const { data, refreshing, error, refresh, store, anchor, more } = transcript;
  // an unreadable chat's next step is a button (the raw error is under Details): continue in chat when it can, else read again
  const next = !resume.reason ? { label: "Continue in chat", run: () => void resume.start() } : { label: "Try again", run: refresh };
  const status = refreshing ? "Reading…" : !reader ? `Offline · showing messages from ${stamp(data?.reportedAt ?? 0)}`
    : error ? `Could not refresh · ${readError(error)}` : data?.restarted ? "The chat changed, so it was read again" : "";
  const moreButton = data?.next && <Button className="sessions-more" disabled={!reader || refreshing} onClick={more}>
    {data.next.kind === "forward" ? "Load more messages" : "Load earlier messages"}</Button>;
  return <div className="sessions-history">
    {!data && <TranscriptFailure online={!!reader} error={error} next={next} refresh={refresh} />}
    {data && <>
      {(status || data.next?.kind === "backward" || data.next?.kind === "other") && <div className="sessions-history-bar">
        {data.next?.kind !== "forward" && moreButton}<span role="status">{status}</span>
      </div>}
      {data.rows.length ? <div className="sessions-timeline"><ReadOnlyTranscript store={store} loadMedia={reader?.loadMedia} sessionId={row.id} cwd={row.cwd ?? null} initialViewport={anchor} /></div>
        : <ModuleState kind="empty" title="No messages yet" />}
      {data.next?.kind === "forward" && moreButton}
    </>}
  </div>;
}

/** The transcript has no page yet: loading, offline, or why it could not be read, with the next step. */
function TranscriptFailure({ online, error, next, refresh }: { online: boolean; error: unknown; next: { label: string; run: () => void }; refresh: () => void }) {
  if (!online) return <ModuleState kind="offline" title="Connect to zeta to read this chat" />;
  if (!error) return <ModuleState kind="loading" title="Loading the chat" />;
  if (error instanceof TranscriptMissing) return <ModuleState kind="failed" title={CHAT_UNREADABLE_TITLE} detail={CHAT_UNREADABLE_DETAIL} action={next} />;
  if (error instanceof ReadLimit) return <ModuleState kind="unsupported" title="Could not read this chat" detail={readError(error)} />;
  return <ModuleState kind="failed" title="Could not read this chat" detail="The error is under Details." action={{ label: "Try again", run: refresh }} />;
}

// zeta can prefix a title that already starts with its kind ("Decision: decision: …"); the kind tag says it once
const itemTitle = ({ kind, title }: AttentionItem) => title.replace(new RegExp(`^${kind}:\\s*${kind}:\\s*`, "i"), "") || title;
const kindWords: Record<string, string> = { decision: "Decision", deferred: "Deferred", answer: "Answer", decided: "Decided" };

/**
 * What waits on the user, and what is only for them to know. zeta serve has no method to answer or dismiss an item:
 * the achilles chat that holds the session can, else the zeta terminal's `/decisions`.
 */
export function SessionAttention({ row, reader, chat }: { row: SessionRow; reader?: SessionsReader; chat?: Chat }) {
  const read = reader?.attention;
  const load = useMemo(() => read ? (signal: AbortSignal) => read(row, signal) : undefined, [read, row.id, row.project]);
  const { data, refreshing, error, refresh } = useRead(load, 30000);
  const open = chat && chatHref(chat);
  return <div className="sessions-attention">
    {!reader ? <ModuleState kind="offline" title="Connect to zeta to see what needs you" />
      : !read ? <ModuleState kind="unsupported" title="Could not read what needs you" detail="the attention list needs a newer zeta" />
      : !data ? error ? <ModuleState kind={error instanceof ReadLimit ? "unsupported" : "failed"} title="Could not read what needs you" detail={readError(error)}
          action={error instanceof ReadLimit ? undefined : { label: "Try again", run: refresh }} />
        : <ModuleState kind="loading" title="Loading what needs you" />
      : <>
        <div className="sessions-history-bar"><span>Updated {stamp(data.reportedAt)}</span><Button disabled={refreshing} onClick={refresh}>Refresh</Button></div>
        {!refreshing && !!error && <p className="sessions-notice" role="status">Could not refresh · {readError(error)}</p>}
        {data.omitted > 0 && <p className="sessions-notice" role="status">{data.omitted} malformed {data.omitted === 1 ? "item" : "items"} omitted</p>}
        {!open && <p className="sessions-help">Answer in the Zeta terminal with /decisions.</p>}
        <AttentionGroup title="Waiting on you" items={data.decisions} empty="Nothing is waiting on you." open={open} />
        <AttentionGroup title="For your information" items={data.notes} empty="Nothing new." open={open} />
      </>}
  </div>;
}

function AttentionGroup({ title, items, empty, open }: { title: string; items: readonly AttentionItem[]; empty: string; open?: string }) {
  return <section className="sessions-attention-group" aria-label={`${title} · ${items.length}`}>
    <h3>{title} <span>{items.length}</span></h3>
    {items.length ? <ul>{items.map((item) => <li key={item.id}>
      <span className="sessions-attention-kind" data-kind={item.kind}>{kindWords[item.kind] ?? item.kind}</span>
      <span className="sessions-attention-title">{itemTitle(item)}</span>
      <time dateTime={item.created}>{timeLabel(item.created)}</time>
      {open && <a className="sessions-attention-link" href={open}>Open in chat</a>}
    </li>)}</ul> : <p className="sessions-attention-empty">{empty}</p>}
  </section>;
}
