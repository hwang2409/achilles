import { Fragment, lazy, Suspense, useEffect, useMemo, useRef, useState, useSyncExternalStore, type MouseEvent, type ReactNode, type Ref } from "react";
import type { ZetaClient } from "@fulcrum/zeta";
import { Button, ButtonLink } from "../surface/Button";
import { ModuleState } from "../surface/ModuleState";
import { ReadingMarkdown } from "../surface/ReadingPanel";
import { chatHref, findChat } from "../surface/AgentNavAdapter";
import { surfaceHref } from "../surface/routes";
import { AgentCancel } from "./AgentControlViews";
import { elapsed, isTerminal, nowSample, stateWord, subscribeNow, ticking, type ChildControls } from "./childControls";
import { ChildComposer } from "./ChildComposer";
import { childHistorySupported, createChildRunsController, newerHistory } from "./childRuns";
import type { ChildSendOwner } from "./childSend";
import { doingLine, held, retryText, span, taskText } from "./doing";
import { readRunOutcome, type AgentRun, type Retry } from "./reads";

// loaded on demand: a static import here puts the transcript's CSS ahead of the chat's own in the one bundle, and
// fulcrum-g1.css then loses ties it must win (its "transitions off" rule turned the branch-from fade back on)
const ReadOnlyTranscript = lazy(() => import("../chat/ReadOnlyTranscript").then((module) => ({ default: module.ReadOnlyTranscript })));
export const short = (id: string) => id.length > 12 ? `${id.slice(0, 7)}…${id.slice(-5)}` : id;
export const stamp = (time: number) => new Date(time).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" });
// "2:04 PM" today, "Nov 7, 2:04 PM" on another day
const clock = (time: number) => new Date(time).toLocaleString([], new Date(time).toDateString() === new Date().toDateString()
  ? { hour: "numeric", minute: "2-digit" } : { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const still = () => () => {};
export const useNow = (live: boolean) => useSyncExternalStore(live ? subscribeNow : still, nowSample);
// a paused run does not count on: zeta's number for it is wall time since its start, pause included. a provider pause
// knows when it began, so the count stops there; another pause has no start time to stop at, so it shows none
const paused = (row: AgentRun) => row.status === "suspended" || !!row.retry || held(row);
const workTime = (row: AgentRun, mono: number) => !paused(row) ? elapsed(row, mono)
  : row.retry && row.startedAt !== undefined ? elapsed({ ...row, status: "completed", elapsedSeconds: Math.max(0, (row.retry.startedAt - row.startedAt) / 1000) }, mono) : undefined;
export function Elapsed({ row }: { row: AgentRun }) {
  const text = workTime(row, useNow(ticking(row) && !paused(row)).mono);
  return text ? <span className="agents-elapsed">{text}</span> : null;
}
export { retryText };
export function RetryLine({ retry }: { retry: Retry }) {
  const words = retryText(retry, useNow(retry.nextAt !== undefined).wall);
  return <>Provider unavailable · {retry.nextAt === undefined ? words
    : <time dateTime={new Date(retry.nextAt).toISOString()} title={new Date(retry.nextAt).toLocaleString()}>{words}</time>}</>;
}
const sessionHref = (id: string) => surfaceHref(`/sessions/${encodeURIComponent(id)}`);
export function StateTag({ row }: { row: AgentRun }) {
  return <span className="agents-state" data-status={row.status} data-waiting={row.waiting ? "true" : undefined}>{row.waiting ?? stateWord(row.status)}</span>;
}
/** What the run is doing now, one plain line with its state mark; a retry counts down, so it ticks. */
export function DoingLine({ row }: { row: AgentRun }) {
  const { wall } = useNow(row.retry?.nextAt !== undefined);
  const line = doingLine(row, wall);
  return <span className="agents-state" data-status={row.status} data-waiting={row.waiting ? "true" : undefined}>{row.retry?.nextAt === undefined ? line
    : <time dateTime={new Date(row.retry.nextAt).toISOString()} title={new Date(row.retry.nextAt).toLocaleString()}>{line}</time>}</span>;
}
// a chat lives on its page's route; ask the chat list for it, else try home
function OpenChat({ sessionId }: { sessionId: string }) {
  const fallback = chatHref({ page_route: "/", session_id: sessionId });
  return <ButtonLink href={fallback} onClick={(event) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    void findChat(sessionId).then((chat) => chat ? chatHref(chat) : fallback, () => fallback).then((href) => location.assign(href));
  }}>Open chat</ButtonLink>;
}

export function AgentRunDetail({ chosen, parent, title, id, invalid, missing, back, follow, client, send, controls, readOnly, reportedAt, refreshing, refresh }: {
  chosen?: AgentRun; parent?: AgentRun; title?: string; id?: string; invalid?: boolean;
  /** the linked run's chat, read in full, has no such run */
  missing?: string;
  back?: Ref<HTMLAnchorElement>; follow?: (event: MouseEvent<HTMLAnchorElement>) => void;
  client: ZetaClient | null; send?: ChildSendOwner; controls?: ChildControls; readOnly?: string; reportedAt: number; refreshing: boolean; refresh: () => void;
}) {
  // Details stays open or closed as the user moves between runs
  const [details, setDetails] = useState(false);
  // a run that leaves the chat's read in the middle of its own cancel keeps its detail, so the cancel review stays
  const last = useRef<{ id?: string; row?: AgentRun }>({});
  if (chosen) last.current = { id, row: chosen };
  else if (last.current.id !== id || !controls) last.current = {};
  chosen ??= last.current.row;
  return <section className="agents-detail" aria-label="agent detail">
    <div className="agents-detail-scroll">
      {back && (id || invalid) && <a className="agents-back" ref={back} href={surfaceHref("/agents")} data-back="true" onClick={follow}>‹ All agents</a>}
      {chosen ? <RunDetail key={id} client={client} row={chosen} parent={parent} rootTitle={title!} details={details} setDetails={setDetails}
          actions={<>{!controls && <OpenChat sessionId={chosen.sessionId} />}{controls && <AgentCancel key={`cancel-${id}`} client={client} row={chosen} parent={parent} title={title} owner={controls} refresh={refresh} readOnly={readOnly} />}</>} />
        : missing ? <div className="agents-missing"><ModuleState kind="empty" title="This agent run is not available." detail="Its chat may hold what it did." /><OpenChat sessionId={missing} /></div>
        : <ModuleState kind="empty" title={id || invalid ? "This agent is not in the list" : "Select an agent"}
          detail={invalid ? "This link is not an agent address." : id ? "Clear the search or load more to find it." : "See what it is doing and what it found."} />}
      {chosen && <RunActivity client={client} row={chosen} />}
    </div>
    {chosen && send && <ChildComposer key={id} client={client} row={chosen} owner={send} readOnly={readOnly} reportedAt={reportedAt} refreshing={refreshing} refresh={refresh} />}
  </section>;
}

const time = (at: number | undefined) => at !== undefined && <time dateTime={new Date(at).toISOString()} title={new Date(at).toLocaleString()}>{stamp(at)}</time>;

// the outcome the chat's card shows; a run read without its chat's live row has none, so read it from the chat
function useOutcome(client: ZetaClient | null, row: AgentRun) {
  const [read, setRead] = useState<{ key: string; text?: string }>();
  const key = JSON.stringify([row.sessionId, row.runId, row.status]);
  const wanted = !!client && !row.reply && (row.status === "completed" || row.status === "failed");
  useEffect(() => {
    if (!wanted) return;
    const abort = new AbortController();
    // no outcome is fine: the line stays out and the activity still shows what the run did
    void readRunOutcome(client!, row, abort.signal).then((text) => { if (!abort.signal.aborted) setRead({ key, text }); }, () => {});
    return () => abort.abort();
  }, [client, key, wanted]);
  return row.reply ?? (read?.key === key ? read.text : undefined);
}

function RunDetail({ client, row, parent, rootTitle, details, setDetails, actions }: {
  client: ZetaClient | null; row: AgentRun; parent?: AgentRun; rootTitle: string; details: boolean; setDetails: (open: boolean) => void; actions: ReactNode;
}) {
  const outcome = useOutcome(client, row);
  const now = useNow(!!row.retry || (ticking(row) && !paused(row)));
  const worked = workTime(row, now.mono);
  const meta = [row.agentType !== "general" && row.agentType, row.startedAt !== undefined && <>started <time dateTime={new Date(row.startedAt).toISOString()} title={new Date(row.startedAt).toLocaleString()}>{clock(row.startedAt)}</time></>,
    row.status !== "completed" && worked && <span className="agents-elapsed">{worked}</span>, row.retry && `paused for ${span(now.wall - row.retry.startedAt)}`].filter(Boolean);
  // zeta's outcome text: a reply when it finished, the error the chat card shows when it failed
  const error = row.status === "failed" ? outcome : undefined;
  const fields: [string, ReactNode][] = [
    ["run id", <code>{row.runId}</code>],
    ["parent run", row.parentRunId ? <code title={parent?.agentType}>{row.parentRunId}</code> : undefined],
    ["chat", <a href={sessionHref(row.sessionId)} title={row.sessionId}>{rootTitle}</a>],
    ["session id", <code>{row.sessionId}</code>],
    // zeta reports 0 completed turns for a run canceled or failed mid-turn; that reads as "did nothing", so say nothing
    ["turns", (row.status === "canceled" || row.status === "failed") && !row.turnsUsed ? undefined : row.turnsUsed], ["tool calls", row.toolCount],
    ["current step", isTerminal(row.status) ? undefined : row.retry ? <RetryLine retry={row.retry} /> : row.currentStep],
    ["retries at", time(row.retry?.nextAt)],
    ["paused since", time(row.retry?.startedAt)],
    ["gives up at", row.retry?.state === "retrying" && time(row.retry.deadlineAt)],
    ["result", row.status === "canceled" ? row.reply : undefined],
    ["execution", row.background === undefined ? undefined : row.background ? "background" : "foreground"],
    ["finished", time(row.finishedAt)],
  ];
  return <header className="agents-run-head">
    <h2>{taskText(row) || row.agentType || "Agent"}</h2>
    <p className="agents-run-doing"><DoingLine row={row} /></p>
    {!!meta.length && <p className="agents-run-meta">{meta.map((part, index) => <Fragment key={index}>{index ? " · " : ""}{part}</Fragment>)}</p>}
    <div className="agents-run-actions">{actions}<Button variant="ghost" aria-expanded={details} onClick={() => setDetails(!details)}>Details</Button></div>
    {error && <p className="agents-run-error" role="note">{error}</p>}
    {row.status === "completed" && outcome && <div className="agents-run-reply"><ReadingMarkdown source={outcome} /></div>}
    {details && <dl>{fields.filter(([, value]) => value !== undefined && value !== false && value !== "").map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>}
  </header>;
}

function RunActivity({ client, row }: { client: ZetaClient | null; row: AgentRun }) {
  return <section aria-label="agent activity" className="agents-activity">
      <h3>Activity</h3>
      {client && childHistorySupported(client) ? <RunHistory client={client} row={row} /> : <p>{client ? newerHistory : "Connect to zeta to see what this agent did."}</p>}
  </section>;
}

export function RunHistory({ client, row }: { client: ZetaClient; row: AgentRun }) {
  const { sessionId, runId } = row;
  const owner = useMemo(() => createChildRunsController(client, { sessionId, runId }), [client, sessionId, runId]);
  const result = useSyncExternalStore(owner.subscribe, owner.snapshot);
  const revision = JSON.stringify([row.status, row.turnsUsed, row.toolCount, row.currentStep, row.finishedAt]);
  const seen = useRef(revision);
  useEffect(() => { void owner.refresh(); return () => owner.close(); }, [owner]);
  useEffect(() => { if (seen.current !== revision) { seen.current = revision; void owner.changed(); } }, [owner, revision]);
  // zeta stores a child's task at spawn, so a running child's empty first read came before that write; a reread, a
  // failed read, or any other state (suspended, idle, unknown) shows its final text instead of loading forever
  const unwritten = (row.status === "running" || row.status === "finishing") && !!result.first && !result.warning && !!result.result && !result.progress?.messages;
  return <>
    {(result.loading || unwritten) && <ModuleState kind="loading" title="Reading activity" />}
    {result.warning && <p role="status">{result.warning}</p>}
    {(result.stale || !result.limited) && <p className="agents-activity-bar">{result.stale && <span role="status">This agent did more since · refresh to see it</span>}
      {!result.limited && <Button disabled={result.loading} onClick={() => void owner.refresh()}>Refresh activity</Button>}</p>}
    {result.result && !unwritten && (result.progress?.complete && result.progress.messages === 0 ? <p>{isTerminal(row.status) ? "No activity" : "No activity yet"}</p>
      : <div className="agents-timeline"><Suspense><ReadOnlyTranscript store={result.result.lease.store} sessionId={row.sessionId} cwd={null} /></Suspense></div>)}
  </>;
}
