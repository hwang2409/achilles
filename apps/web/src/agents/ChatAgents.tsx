import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { createRunStore } from "@fulcrum/core";
import type { ZetaClient } from "@fulcrum/zeta";
import { childRecoveryNotice } from "../chat/ChildRecoveryNotice";
import { Dialog } from "../surface/Dialog";
import { reviewKey, usePendingReviews, type PendingReviews } from "../surface/pendingReviews";
import { AgentSpawn } from "./AgentControlViews";
import { AgentRunDetail, RetryLine, StateTag } from "./AgentRunDetail";
import { stateWord, type ChildControls } from "./childControls";
import type { ChildSendOwner } from "./childSend";
import { createAgentRunsReader, rowKey, type AgentRun } from "./reads";
import "./agents.css";

const idle = () => () => {};
const NOTICE_REREAD_MS = 250;
// from this many runs the list opens with one line of counts per state: running and waiting on the user first, done last
const SUMMARY_FROM = 5;
const rank = (word: string) => word === "running" ? 0 : word === "needs you" ? 1 : word === "done" ? 3 : 2;
export function runsSummary(rows: readonly AgentRun[]) {
  const counts = new Map<string, number>();
  for (const row of rows) {
    const word = row.waiting || row.status === "waiting" ? "needs you" : stateWord(row.status);
    counts.set(word, (counts.get(word) ?? 0) + 1);
  }
  const words = [...counts.keys()].sort((a, b) => rank(a) - rank(b));
  return `${rows.length} agents: ${words.map((word) => `${counts.get(word)} ${word}`).join(", ")}`;
}
/** A spawn or cancel review this chat holds in the app's review store (its request in flight, or a result to show), and the
 * run a cancel is for. Its chat shows the agents dialog again while one is held, so a route that left cannot hide it. */
export function heldAgentReview(reviews: PendingReviews, sessionId: string): { run?: string } | undefined {
  if (reviews.get(reviewKey("agentsSpawn", sessionId))) return {};
  const cancel = reviews.find("agentsCancel", rowKey(sessionId, "").slice(0, -3));
  return cancel ? { run: (JSON.parse(cancel) as string[])[1] } : undefined;
}
const none = { refreshing: false } as ReturnType<ReturnType<typeof createAgentRunsReader>["snapshot"]>;

// this chat's child runs: spawn, the run list, and the chosen run's detail with cancel and send. every write targets sessionId.
export function ChatAgents({ client, store, sessionId, title, controls, send, readOnly, initialRun, opener, onClose, readRuns = createAgentRunsReader }: {
  client: ZetaClient | null; store: ReturnType<typeof createRunStore> | null; sessionId: string; title: string; controls: ChildControls; send: ChildSendOwner; readOnly?: string;
  initialRun?: string; opener: HTMLElement | null; onClose(): void; readRuns?: (client: ZetaClient) => ReturnType<typeof createAgentRunsReader>;
}) {
  const reader = useMemo(() => client ? readRuns(client) : undefined, [client]);
  const snapshot = useSyncExternalStore(reader?.subscribe ?? idle, reader?.snapshot ?? (() => none));
  const reviews = usePendingReviews();
  // a cancel this chat sent before a route took it off screen opens on its run, so its review shows again
  const [chosenRun, choose] = useState(() => {
    return initialRun ?? heldAgentReview(reviews, sessionId)?.run;
  });
  // a held write keeps the refresh of the view that sent it: once that view's reader stopped, the refresh does nothing
  const live = useRef(reader);
  const refresh = () => { if (live.current === reader) void reader?.refresh({ root: sessionId }); };
  useEffect(() => { live.current = reader; refresh(); return () => { live.current = undefined; reader?.stop(); }; }, [reader, sessionId]);
  // so a spawn or cancel held from an earlier view of this chat rereads this view's list when it ends
  const inherited = useRef(heldAgentReview(reviews, sessionId) !== undefined);
  const holding = useSyncExternalStore(reviews.subscribe, () => heldAgentReview(reviews, sessionId) !== undefined);
  useEffect(() => { if (inherited.current && !holding) { inherited.current = false; refresh(); } }, [holding]);
  // zeta keeps the old retry time until its probe ends: a paused or resumed notice in this chat rereads the list once
  // (several notices in one burst share the read); the read adds no transcript rows, so it cannot loop
  useEffect(() => {
    if (!store || !reader) return;
    reader.storesChanged();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = store.subscribeOutline(() => {
      const added = store.getOutlineSnapshot().change?.splices.flatMap((splice) => splice.items) ?? [];
      if (!added.some(({ id }) => childRecoveryNotice(store.getItem(id)))) return;
      clearTimeout(timer);
      timer = setTimeout(() => void reader.refresh({ root: sessionId }), NOTICE_REREAD_MS);
    });
    return () => { stop(); clearTimeout(timer); };
  }, [store, reader, sessionId]);
  const { report, refreshing, warning } = snapshot;
  const rows = report?.rows ?? [];
  const id = chosenRun ? rowKey(sessionId, chosenRun) : undefined;
  // the reader owns each row: the report with the run's live transcript row (step, waiting state, reply) laid over it
  const chosen = rows.find((row) => row.runId === chosenRun);
  const parent = chosen?.parentRunId ? rows.find((row) => row.runId === chosen.parentRunId) : undefined;
  return <Dialog className="chat-agents" title="Agents in this chat" opener={opener} onClose={onClose}
    actions={<button type="button" className="ui-button" disabled={!reader || refreshing} onClick={refresh}>{refreshing ? "Refreshing…" : "Refresh"}</button>}>
      <div className="dialog-content">
        <AgentSpawn client={client} owner={controls} refresh={refresh} sessionId={sessionId} title={title} readOnly={readOnly} />
        {warning && <p role="status">{warning}</p>}
        {rows.length >= SUMMARY_FROM && <p className="chat-agents-summary">{runsSummary(rows)}</p>}
        {report && (rows.length ? <ul className="chat-agents-runs">{rows.map((row) => <li key={row.runId}>
          <button type="button" className="agents-row" aria-current={row.runId === chosenRun ? "true" : undefined} onClick={() => choose(row.runId)}>
            <span className="agents-row-copy"><span className="agents-row-title"><b>{row.agentType ?? "agent"}</b>{row.description ? ` ${row.description}` : ""}</span><small><StateTag row={row} />{row.retry && <> · <RetryLine retry={row.retry} /></>}</small></span>
          </button>
        </li>)}</ul> : <p>no agents in this chat yet.</p>)}
        {id && <AgentRunDetail chosen={chosen} parent={parent} title={title} id={id} client={client} send={send} controls={controls} readOnly={readOnly}
          reportedAt={report?.reportedAt ?? 0} refreshing={refreshing} refresh={refresh} />}
      </div>
  </Dialog>;
}
