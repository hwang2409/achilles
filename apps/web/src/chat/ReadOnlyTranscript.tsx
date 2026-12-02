import type { createRunStore } from "@fulcrum/core";
import { storeToolView } from "@fulcrum/core/internal";
import { Fallback, RunProvider, subAgentRow, Timeline, toolSummary, useItem, useItemSelector, useRunStatus, type Renderers, type TimelineViewport, type ToolItem } from "@fulcrum/react";
import { createContext, useContext, useSyncExternalStore, type ComponentProps } from "react";
import type { ComposerDelivery } from "../composer/composerDelivery";
import { ApprovalActions } from "./ApprovalActions";
import { ToolDisclosure, useOneTabStop } from "./CompactTool";
import { renderers } from "./renderers";
import "@fulcrum/react/styles.css";
import "@fulcrum/highlight/styles.css";
import "./transcript.css";

/** How an ended approval reads: only a stopped turn is "stopped"; zeta closes the rest unanswered (its controller left,
 * a restart, a child's cleanup), and an end with no stored outcome was not answered either. */
function endedWord(end: { decision?: "approve" | "deny" | "abort"; data?: Record<string, unknown> }) {
  if (end.decision === "approve") return "allowed";
  if (end.decision === "deny") return "denied";
  return end.decision === "abort" && end.data?.reason === "turn_canceled" ? "stopped" : "not answered";
}

/** An approval: pending is the one ochre block in a transcript, with answers only under an ApprovalContext; a decided one is a quiet line. */
function ReadApproval({ id }: { id: string }) {
  const item = useItem(id);
  if (item?.type !== "approval" || item.request.type !== "approval_request") return <Fallback id={id} />;
  const { tool_call, view } = item.request;
  const name = tool_call.name.trim().slice(0, 260) || "a tool";
  if (item.ended) {
    const decision = item.ended.type === "approval_end" ? endedWord(item.ended) : "not answered";
    return <p className="approval-line" data-part="approval" data-id={id} data-state="done">{name} {decision}</p>;
  }
  // the request holds zeta's wire view (a diff or file as a string); the summary reads stored text, as fulcrum's own Approval
  let command: string | undefined;
  try { command = toolSummary({ tool_call, view: storeToolView(view) } as ToolItem); }
  catch { /* a summary that cannot be drawn never takes the answers with it */ }
  return <section className="approval" data-part="approval" data-id={id} data-state="pending" role="status" aria-label={`Waiting for approval to run ${name}`}>
    <header><span className="attention">approval needed</span><span>{name}</span></header>
    {command && <pre className="approval-command"><code>{command}</code></pre>}
    <p>Waiting for approval to run {name}.</p>
    <ApprovalActions requestId={item.request.request_id} tool={name} />
  </section>;
}

// the app has no child-run view yet, so the row only reads; fulcrum's own row would say "details unavailable".
// shortcut: the elapsed time is taken at render and does not tick, until the agents view lands
function SubAgentRow({ id }: { id: string }) {
  const item = useItem(id);
  if (item?.type !== "sub_agent") return <Fallback id={id} />;
  const row = subAgentRow(item, null, Date.now());
  return <div data-part="sub-agent" data-state={item.status} title={row.title}>
    {row.name && <span data-part="sub-agent-name">{row.name}</span>}
    <span data-part="sub-agent-task">{row.task}</span>
    <span data-part="sub-agent-meta">{[row.status, row.meta].filter(Boolean).join(" · ")}</span>
  </div>;
}

// the composer's in-flight message: its steer echo shows here only once the composer lets the row go
const InFlightContext = createContext<string | undefined>(undefined);
const noSubscribe = () => () => {};
const none = () => undefined;

function UserRow({ id }: { id: string }) {
  const steer = useItemSelector(id, (item) => item?.type === "user" && item.event.type === "user_message" && item.event.mode === "steer" ? item.event.delivery_id : undefined);
  const inFlight = useContext(InFlightContext);
  const pending = steer !== undefined && steer === inFlight;
  const ref = useOneTabStop<HTMLDivElement>(pending);
  return pending ? <div ref={ref} data-part="row-empty" hidden /> : <Fallback id={id} />;
}

/** One quiet line under the transcript while a turn runs, so a turn that has not written anything yet still shows. */
function TurnActivity() {
  return useRunStatus() === "running" ? <p className="turn-activity" role="status">Working…</p> : null;
}

// fulcrum's default user row (Fallback) has no "branch from here"
const readRenderers: Renderers = { ...renderers, user: UserRow, approval: ReadApproval, sub_agent: SubAgentRow };

/** The chat's transcript: no composer or branch; approval answers only through an ApprovalContext. Its parent must give it a definite height. */
export function ReadOnlyTranscript({ store, loadMedia, sessionId, cwd, initialViewport, delivery }: {
  store: ReturnType<typeof createRunStore>; loadMedia?: ComponentProps<typeof RunProvider>["loadMedia"]; sessionId: string; cwd: string | null;
  /** this chat's composer owner: the steer it shows in flight is not drawn twice */
  delivery?: Pick<ComposerDelivery, "subscribe" | "inFlightId"> | null;
  /** where a new store opens; without it, at the newest message */
  initialViewport?: TimelineViewport;
}) {
  const inFlight = useSyncExternalStore(delivery?.subscribe ?? noSubscribe, delivery?.inFlightId ?? none);
  return <div className="transcript">
    <RunProvider store={store} loadMedia={loadMedia}><ToolDisclosure sessionId={sessionId} cwd={cwd}><InFlightContext.Provider value={inFlight}>
      <Timeline renderers={readRenderers} virtual initialViewport={initialViewport} aria-label="transcript" />
      <TurnActivity />
    </InFlightContext.Provider></ToolDisclosure></RunProvider>
  </div>;
}
