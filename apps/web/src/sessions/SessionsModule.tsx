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
import { CHAT_MISSING_LINE, CHAT_MISSING_TITLE, CHAT_UNREADABLE_DETAIL, CHAT_UNREADABLE_TITLE } from "../chat/ChatOpenFailure";
import { WRITE_SURFACE } from "../writeSurfaces";
import { pendingApprovals } from "../zeta/approvals";
import { toolPhraseParts } from "../chat/toolPhrase";
import { plainTitle } from "../text/plainTitle";
import { readablePagesProject } from "../zeta/project";
import "./sessions.css";

type ContinueSession = (id: string, signal: AbortSignal) => Promise<string | null>;

const stamp = (time: number) => new Date(time).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" });
const sentenceCase = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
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
const stateWord = (state: SessionRow["status"], held: boolean) => state === "unknown" && held ? "Open elsewhere" : stateWords[state];
function StateTag({ state, held }: { state: SessionRow["status"]; held: boolean }) {
  if (state === "unknown" && held) return <span className="sessions-state" data-status="elsewhere" title="Open in another Zeta window">{stateWord(state, held)}</span>;
  return <span className="sessions-state" data-status={state}>{stateWord(state, held)}</span>;
}
/** another zeta process (the tui, or another serve) holds the chat: only it can continue it */
const heldElsewhere = (row: SessionRow) => row.inUse && !row.resident;

// zeta serve reads only the chats of the project it runs in.
// until the user decides whether chats of other projects show here, they are listed with a calm note: false hides them
const SHOW_OTHER_PROJECT_CHATS = true;
/** a chat of another zeta project (made in the zeta tui): this page cannot read or continue it */
const otherProjectChat = (row: SessionRow, readableProjectId: string | undefined) =>
  readableProjectId !== undefined && typeof row.project === "string" && row.project !== readableProjectId;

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

  const readableProjectId = readablePagesProject(client);
  const rows = data?.items ?? [];
  const row = rows.find((one) => one.id === id);
  const owned = new Set(chats.map((chat) => chat.session_id));
  const detailRequested = !!id || invalid;
  return <section className="module-frame sessions-frame">
    <header className="sessions-head ui-page-header">
      <h1>All chats</h1>
      <Button className="sessions-new" onClick={newChat} disabled={!client}>New chat</Button>
    </header>
    <ShellDockSlot />
    {!data ? <div className="module-body">
      {!client ? connecting ? <ModuleState kind="loading" title="Connecting to Zeta" /> : <ModuleState kind="offline" title="Can't reach Zeta" detail="Retrying on its own." action={{ label: "Retry now", run: retry }} />
        : error && !refreshing ? <ModuleState kind="failed" title="Could not load chats" detail={readError(error)} action={{ label: "Retry now", run: refresh }} />
        : <ModuleState kind="loading" title="Loading chats" />}
    </div> : <>
      {!client && <p className="sessions-notice" role="status">Zeta is offline · showing chats from {stamp(data.reportedAt)} <Button onClick={retry}>Retry now</Button></p>}
      <div className="sessions-split" data-detail={detailRequested}>
        <SessionCatalog result={{ data, error, refreshing, refresh }} online={!!client} id={id} owned={owned} unsent={unsent} names={names} readableProjectId={readableProjectId} search={search} rowRefs={rowRefs} follow={follow} detailRequested={detailRequested}>
          <DetailPane id={id} row={row} view={view} invalid={invalid} complete={data.complete} reader={reader} names={names}
            other={!!row && otherProjectChat(row, readableProjectId)} chat={row && chats.find((chat) => chat.session_id === row.id)} detail={detail} follow={follow} continueSession={continueSession} />
        </SessionCatalog>
      </div>
    </>}
  </section>;
}

const any = "Any";
type Follow = (event: MouseEvent<HTMLAnchorElement>, url: string) => void;
type CatalogResult = ReturnType<typeof useRead<Awaited<ReturnType<SessionsReader["catalog"]>>>>;
function SessionCatalog({ result, online, id, owned, unsent, names, readableProjectId, search, rowRefs, follow, detailRequested, children }: {
  result: CatalogResult & { data: NonNullable<CatalogResult["data"]> }; online: boolean; id?: string; owned: Set<string>; unsent?: Set<string>; names?: ProjectNames; readableProjectId?: string;
  search: RefObject<HTMLInputElement | null>; rowRefs: RefObject<Map<string, HTMLAnchorElement>>; follow: Follow;
  detailRequested: boolean; children: ReactNode;
}) {
  const { data, error, refreshing, refresh } = result;
  const rows = data.items.filter((one) => one.id === id || ((!!one.preview || !unsent?.has(one.id)) && (SHOW_OTHER_PROJECT_CHATS || !otherProjectChat(one, readableProjectId))));
  const [query, setQuery] = useState("");
  const [projectFilter, setProject] = useState(any);
  const [statusFilter, setStatus] = useState(any);
  const projectName = (value: SessionRow["project"]) => projectLabel(value, names);
  const projects = [...new Set(rows.map((one) => projectName(one.project)).filter((p): p is string => p !== undefined))].sort();
  const states = [...new Set(rows.filter((one) => one.state).map((one) => stateWord(one.status, one.inUse)))].sort();
  const filter = query.trim().toLowerCase();
  const shown = rows.filter((one) => (!filter || one.title.toLowerCase().includes(filter) || one.preview?.toLowerCase().includes(filter) || one.id.toLowerCase() === filter) &&
    (projectFilter === any || projectName(one.project) === projectFilter) &&
    (statusFilter === any || stateWord(one.status, one.inUse) === statusFilter));
  return <><section className="sessions-catalog" aria-label="All chats">
    <div className="sessions-filters">
      <input ref={search} type="search" aria-label="Search chats by title, first message or id" placeholder="Search chats" value={query} onChange={(event) => setQuery(event.target.value)} />
      <div>
        {!!projects.length && <EnumListbox label="Project" value={projectFilter} options={[any, ...projects]} onChange={setProject} />}
        {!!states.length && <EnumListbox label="State" value={statusFilter} options={[any, ...states]} onChange={setStatus} />}
        <Button disabled={!online || refreshing} onClick={refresh}>Refresh now</Button>
      </div>
    </div>
    {online && (refreshing || !!error) && <p className="sessions-notice" role="status">{refreshing ? "Refreshing…" : `Showing chats from ${stamp(data.reportedAt)} · refresh failed · ${readError(error)}`}</p>}
    {data.warnings.map((warning) => <p key={warning} className="sessions-notice" role="status">{data.staleState !== undefined ? `Showing state from ${stamp(data.staleState)} · refresh failed · ` : ""}{warning}</p>)}
    {data.omitted > 0 && <p className="sessions-notice" role="status">{data.omitted} malformed {data.omitted === 1 ? "row" : "rows"} omitted</p>}
    {!shown.length ? <ModuleState kind="empty" title={rows.length ? "No matching chats" : data.complete ? "No chats yet" : "No chats in this view"}
      detail={rows.length ? "Search for a title, first message or full id, or clear the filters." : data.complete ? "Chats show here after Zeta saves them." : "The list is incomplete."}
      action={rows.length ? { label: "Clear filters", run: () => { setQuery(""); setProject(any); setStatus(any); search.current?.focus(); } } : undefined} />
      : <ul className="sessions-rows">{shown.map((one) => <li key={one.id}>
        <a className="sessions-row" ref={(node) => { if (node) rowRefs.current.set(one.id, node); else rowRefs.current.delete(one.id); }}
          href={href(one.id)} aria-current={one.id === id ? "page" : undefined} onClick={(event) => follow(event, href(one.id))}>
          <strong title={one.title}>{plainTitle(one.title)}</strong>
          <span className="sessions-row-time">{one.updated && <time dateTime={one.updated}>{timeLabel(one.updated)}</time>}</span>
          {/* the title is the chat's name, or its first message when it has none: then the first message is not said twice */}
          {one.name && one.preview && one.preview !== one.name && <small className="sessions-row-preview">{one.preview}</small>}
          <small className="sessions-row-meta"><StateTag state={one.status} held={one.inUse} />
            {!!one.state?.attention && <> · <span className="sessions-row-attention">{one.state.attention} open<span className="sessions-visually-hidden">
              {one.state.attention === 1 ? " decision" : " decisions"}</span></span></>}
            {[projectName(one.project), owned.has(one.id) && "In a page", otherProjectChat(one, readableProjectId) && "Open it in Zeta"].filter(Boolean).map((part) => ` · ${part}`)}</small>
        </a>
      </li>)}</ul>}
  </section>
    {(detailRequested || rows.length > 0 || !data.complete || filter || projectFilter !== any || statusFilter !== any) && children}
  </>;
}

function DetailPane({ id, row, view, invalid, complete, reader, names, other, chat, detail, follow, continueSession }: {
  id?: string; row?: SessionRow; view: View; invalid: boolean; complete: boolean; reader?: SessionsReader; names?: ProjectNames; other: boolean;
  chat?: Chat; detail: RefObject<HTMLElement | null>; follow: Follow; continueSession: ContinueSession;
}) {
  const back = view === "detail" ? href() : href(id);
  return <section className="sessions-detail" ref={detail} tabIndex={-1} aria-label={view === "detail" ? "Chat" : "What needs you"}>
    {(id || invalid) && <a className="sessions-back" href={back} onClick={(event) => follow(event, back)}>
      {view === "detail" ? "← All chats" : "← Chat"}
    </a>}
    {invalid ? <ModuleState kind="failed" title="Invalid chat link" /> : row ? <SessionDetail key={row.id} row={row} reader={reader} view={view} names={names}
      other={other} chat={chat} follow={follow} continueSession={continueSession} /> : id ? <ModuleState kind="empty" title={CHAT_MISSING_TITLE} detail={complete ? CHAT_MISSING_LINE : "The list is incomplete."} />
      : <ModuleState kind="empty" title="Select a chat" />}
  </section>;
}

function SessionDetail({ row, reader, view, names, other, chat, follow, continueSession }: {
  row: SessionRow; reader?: SessionsReader; view: View; names?: ProjectNames; other: boolean; chat?: Chat; follow: Follow; continueSession: ContinueSession;
}) {
  const [details, setDetails] = useState(false);
  const agents = useCollection(reader, row, "agents");
  const tasks = useCollection(reader, row, "background_tasks");
  const transcript = useTranscript(reader, row);
  const resume = useContinue(row, !!reader, continueSession);
  const snapshot = [agents.data, tasks.data].filter((data) => !!data).sort((a, b) => b.reportedAt - a.reportedAt)[0]?.state ?? row.state;
  const state = snapshot?.status ?? "unknown";
  const open = view !== "attention" ? snapshot?.attention ?? 0 : 0;
  const needs = state === "approval" || !!open;
  return <>
    <div className="sessions-title"><h2 title={row.title}>{plainTitle(row.title)}</h2>
      <p>{projectLabel(row.project, names) && `${projectLabel(row.project, names)} · `}
        {row.created && <span className="sessions-started">started {startedAt.format(new Date(row.created))} · </span>}
        {row.updated && `last active ${formatAgo(Date.parse(row.updated) * 1e6)}`}
        {/* "Needs you" is said once: the line below names what */}
        {!(needs && state === "approval" && view !== "attention") && <>{row.updated && " · "}<StateTag state={state} held={row.inUse} /></>}</p>
      {/* what is waiting on the user is what is going on: never behind Details */}
      {view !== "attention" && <NeedsYou row={row} approval={state === "approval"} open={open} transcript={transcript} reader={reader} follow={follow} />}</div>
    <ContinueAction resume={resume} hidden={other}>
      <Button aria-expanded={details} aria-controls="sessions-details" onClick={() => setDetails(!details)}>Details</Button>
      {reader && view !== "attention" && <Button disabled={transcript.refreshing} onClick={transcript.latest}>Refresh</Button>}
    </ContinueAction>
    {details && <SessionFacts row={row} reader={reader} snapshot={snapshot} agents={agents} tasks={tasks} transcript={transcript} chat={chat} follow={follow} />}
    {view === "attention" ? <SessionAttention row={row} reader={reader} chat={chat} />
      : <SessionTranscript row={row} reader={reader} transcript={transcript} other={other ? projectLabel(row.project, names) ?? "another" : undefined} />}
  </>;
}

/** One line on what waits on the user: a pending approval, open attention items, or both; nothing when neither. */
function NeedsYou({ row, approval, open, transcript, reader, follow }: {
  row: SessionRow; approval: boolean; open: number; transcript: TranscriptRead; reader?: SessionsReader; follow: Follow;
}) {
  if (!approval && !open) return null;
  // zeta's state names no tool: the pending call is the read transcript's newest open approval, when it has one
  const ask = approval ? pendingApprovals(transcript.store).at(-1)?.request.tool_call as { name?: string; arguments?: unknown } | undefined : undefined;
  const link = href(row.id, "attention");
  return <p className="sessions-needs">Needs you: {approval && (ask?.name ? `Approve “${approvalObject(ask.name, ask.arguments)}”` : "Approve a tool call")}
    {approval && !!open && " · "}
    {/* offline or an older zeta: the cached count stays, without a link to a list that cannot load */}
    {!!open && (reader?.attention ? <a className="sessions-attention-link" href={link} onClick={(event) => follow(event, link)}>{open} open · Review</a> : `${open} open`)}</p>;
}
// the call waits, so it is named by what it acts on ("npm test"), never in the past tense ("Ran npm test")
const approvalObject = (name: string, args: unknown) => toolPhraseParts(name, args).object ?? name.trim();

/** The technical facts behind the Details toggle: ids, paths, counts, and read problems. */
function SessionFacts({ row, reader, snapshot, agents, tasks, transcript, chat, follow }: {
  row: SessionRow; reader?: SessionsReader; snapshot: SessionRow["state"]; agents: CollectionResult; tasks: CollectionResult;
  transcript: TranscriptRead; chat?: Chat; follow: Follow;
}) {
  const [copied, setCopied] = useState("");
  const attentionHref = href(row.id, "attention");
  const malformed = (transcript.data?.omitted ?? 0) + (agents.data?.omitted ?? 0) + (tasks.data?.omitted ?? 0);
  const fields = ([
    ["Chat id", <><code title={row.id}>{short(row.id)}</code> <Button variant="ghost" className="sessions-copy" onClick={async () => {
      try { await navigator.clipboard.writeText(row.id); setCopied("Copied"); } catch { setCopied("Could not copy"); }
    }}>Copy</Button><span role="status">{copied}</span></>],
    ["Project id", row.project || undefined], ["Parent chat", row.parent || undefined],
    ["Model", [row.model, row.provider].filter(Boolean).join(" · ") || undefined], ["Profile", snapshot?.profile], ["Working directory", row.cwd],
    ["Child agents", <CollectionList result={agents} count={snapshot?.children} live={live(row, snapshot?.status)} link={(item) => surfaceHref(`/agents/${encodeURIComponent(row.id)}/${encodeURIComponent(item.id)}`)} />],
    // zeta lists and cancels a task only for the tab that holds its chat (run_work), never from this page
    ["Background tasks", <CollectionList result={tasks} count={snapshot?.tasks} live={live(row, snapshot?.status)}
      footer={chat && tasks.data?.items.some((item) => item.status === "running") && <a className="sessions-attention-link" href={chatHref(chat)}>Open the chat to cancel</a>} />],
    ["Attention", snapshot?.attention ? reader?.attention
      ? <a className="sessions-attention-link" href={attentionHref} onClick={(event) => follow(event, attentionHref)}>{snapshot.attention} open</a> : `${snapshot.attention} open` : undefined],
    ["Messages read at", transcript.data && stamp(transcript.data.reportedAt)],
    ["Read error", transcript.error ? readError(transcript.error) : undefined],
    ["Malformed rows", malformed ? `${malformed} omitted` : undefined],
  ] as const satisfies readonly (readonly [string, ReactNode])[]).filter(([, value]) => value !== undefined);
  return <dl className="sessions-fields" id="sessions-details">
    {fields.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
  </dl>;
}

/** why "Continue in chat" cannot run now, or null when it can */
const continueBlock = (row: SessionRow, online: boolean) => row.parent != null
  ? "This is a sub-agent's chat. Open its parent chat to continue."
  : heldElsewhere(row) ? sessionOwned : !online ? "Connect to zeta to continue this chat." : null;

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

/** the main action row; `hidden`: a chat this page cannot continue keeps only the other actions */
function ContinueAction({ resume: { pending, error, reason, start, button }, hidden, children }: { resume: Continue; hidden: boolean; children?: ReactNode }) {
  return <div className="sessions-continue">
    <div className="sessions-actions">
      {!hidden && <Button ref={button} variant="primary" data-write-surface={WRITE_SURFACE.sessionsContinue}
        disabled={!!reason && !pending} aria-disabled={pending || undefined} aria-describedby={reason || error ? "sessions-continue-status" : undefined}
        onClick={() => void start()}>{pending ? "Continuing…" : "Continue in chat"}</Button>}
      {children}
    </div>
    <p className="sessions-help" id="sessions-continue-status" role="status">{!hidden && (reason ?? error)}</p>
  </div>;
}

function useCollection(reader: SessionsReader | undefined, row: SessionRow, kind: Collection) {
  const load = useMemo(() => reader ? (signal: AbortSignal) => reader.collection(row.id, kind, signal) : undefined, [reader, row.id, kind]);
  return useRead(load, row.status === "running" || row.status === "approval" ? 5000 : 30000);
}
type CollectionResult = ReturnType<typeof useCollection>;
type CollectionItem = NonNullable<CollectionResult["data"]>["items"][number];

// zeta's stored child and task states, in the words the agents page uses
const itemWords: Record<string, string> = { running: "Working", idle: "Idle", waiting: "Waiting", finished: "Done", failed: "Failed", cancelled: "Stopped", unknown: "Unknown" };
const kindWords: Record<string, string> = { bash: "Command", run_background: "Background command", zeta_background: "Zeta task" };
// a chat no zeta process holds runs nothing: a child or task stored as running stopped when its process ended.
// zeta's "idle" also names a held chat at its prompt, whose children may run: only a chat nobody holds is not live
const live = (row: SessionRow, status?: SessionRow["status"]) => row.inUse || row.resident || (status !== "idle" && status !== "failed");
const itemState = (status: string, chatLive: boolean) => !chatLive && (status === "running" || status === "waiting")
  ? "Stopped (Zeta is not running this chat)" : itemWords[status] ?? "Unknown";

function CollectionList({ result, count, live: chatLive, link, footer }: {
  result: CollectionResult; count?: number; live: boolean; link?: (item: CollectionItem) => string; footer?: ReactNode;
}) {
  const { data, refreshing, error, refresh } = result;
  return <>
    {data ? `${data.items.length}${data.complete ? "" : " loaded"}` : count ?? (refreshing ? "Loading…" : "")}
    {!!error && <p role="status">{data && `Showing data from ${stamp(data.reportedAt)} · refresh failed · `}{readError(error)} {!(error instanceof ReadLimit) && <Button onClick={refresh}>Retry</Button>}</p>}
    {!!data?.items.length && <ul className="sessions-collection">{data.items.map((item) => {
      const name = item.task || (link ? item.label && sentenceCase(item.label) : item.label && kindWords[item.label]) || (link ? "Agent" : "Task");
      const text = `${name} · ${itemState(item.status, chatLive)}`;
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

function SessionTranscript({ row, reader, transcript, other }: { row: SessionRow; reader?: SessionsReader; transcript: TranscriptRead; other?: string }) {
  const { data, refreshing, error, refresh, store, anchor, more } = transcript;
  const status = refreshing ? "Reading…" : !reader ? `Offline · showing messages from ${stamp(data?.reportedAt ?? 0)}`
    : error ? `Could not refresh · ${readError(error)}` : data?.restarted ? "The chat changed, so it was read again" : "";
  const moreButton = data?.next && <Button className="sessions-more" disabled={!reader || refreshing} onClick={more}>
    {data.next.kind === "forward" ? "Load more messages" : "Load earlier messages"}</Button>;
  return <div className="sessions-history">
    {!data && <TranscriptFailure row={row} online={!!reader} error={error} other={other} refresh={refresh} />}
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

/** zeta's own words for why it could not read, closed until asked for */
const RawError = ({ error }: { error: unknown }) => <details className="sessions-raw"><summary>Details</summary><p>{readError(error)}</p></details>;

/**
 * The transcript has no page yet: loading, offline, or why it could not be read. A chat zeta keeps out of this page
 * (another window holds it, or it belongs to another project) is a normal state: calm words and the one next step.
 */
function TranscriptFailure({ row, online, error, other, refresh }: { row: SessionRow; online: boolean; error: unknown; other?: string; refresh: () => void }) {
  if (!online) return <ModuleState kind="offline" title="Connect to Zeta to read this chat" />;
  if (!error) return <ModuleState kind="loading" title="Loading the chat" />;
  if (heldElsewhere(row) && error instanceof TranscriptMissing) return <ModuleState kind="empty" title="This chat is open in another Zeta window"
    detail="Read and continue it there. Its messages show here after it closes there."><RawError error={error} /></ModuleState>;
  if (other !== undefined && error instanceof TranscriptMissing) return <ModuleState kind="empty" title={`This chat belongs to the ${other} project`}
    detail="Achilles reads only the chats of its own pages. Open it in Zeta:"><OpenInZeta row={row} /><RawError error={error} /></ModuleState>;
  if (error instanceof TranscriptMissing) return <ModuleState kind="failed" title={CHAT_UNREADABLE_TITLE} detail={CHAT_UNREADABLE_DETAIL}><RawError error={error} /></ModuleState>;
  if (error instanceof ReadLimit) return <ModuleState kind="unsupported" title="Could not read this chat" detail={readError(error)} />;
  return <ModuleState kind="failed" title={CHAT_UNREADABLE_TITLE} action={{ label: "Try again", run: refresh }}><RawError error={error} /></ModuleState>;
}

/** the terminal command that opens the chat in zeta, from its own folder when zeta knows it */
function OpenInZeta({ row }: { row: SessionRow }) {
  const [copied, setCopied] = useState("");
  const command = `${row.cwd ? `cd ${shellWord(row.cwd)} && ` : ""}zeta --resume ${row.id}`;
  return <p className="sessions-command"><code>{command}</code> <Button variant="ghost" onClick={async () => {
    try { await navigator.clipboard.writeText(command); setCopied("Copied"); } catch { setCopied("Could not copy"); }
  }}>Copy</Button><span role="status">{copied}</span></p>;
}
const shellWord = (text: string) => /^[\w@%+=:,./-]+$/.test(text) ? text : `'${text.replace(/'/g, `'\\''`)}'`;

// zeta can prefix a title that already starts with its kind ("Decision: decision: …"); the kind tag says it once
const itemTitle = ({ kind, title }: AttentionItem) => title.replace(new RegExp(`^${kind}:\\s*${kind}:\\s*`, "i"), "") || title;
const attentionKinds: Record<string, string> = { decision: "Decision", deferred: "Deferred", answer: "Answer", decided: "Decided" };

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
      : !read ? <ModuleState kind="unsupported" title="Could not read what needs you" detail="The attention list needs a newer Zeta." />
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
      <span className="sessions-attention-kind" data-kind={item.kind}>{attentionKinds[item.kind] ?? item.kind}</span>
      <span className="sessions-attention-title">{itemTitle(item)}</span>
      <time dateTime={item.created}>{timeLabel(item.created)}</time>
      {open && <a className="sessions-attention-link" href={open}>Continue in chat</a>}
    </li>)}</ul> : <p className="sessions-attention-empty">{empty}</p>}
  </section>;
}
