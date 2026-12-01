import type { createRunStore } from "@fulcrum/core";
import { Fallback, RunProvider, subAgentRow, Timeline, toolSummary, useItem, useItemSelector, useRunStatus, type Renderers, type TimelineViewport, type ToolItem } from "@fulcrum/react";
import type { ComponentProps } from "react";
import { ApprovalActions } from "./ApprovalActions";
import { ToolDisclosure, useOneTabStop } from "./CompactTool";
import { renderers } from "./renderers";
import "@fulcrum/react/styles.css";
import "@fulcrum/highlight/styles.css";
import "./transcript.css";

const DECISION = { approve: "allowed", deny: "denied", abort: "stopped" } as const;

/** An approval: pending is the one ochre block in a transcript, with answers only under an ApprovalContext; a decided one is a quiet line. */
function ReadApproval({ id }: { id: string }) {
  const item = useItem(id);
  if (item?.type !== "approval" || item.request.type !== "approval_request") return <Fallback id={id} />;
  const { tool_call, view } = item.request;
  const name = tool_call.name.trim().slice(0, 260) || "a tool";
  if (item.ended) {
    const decision = item.ended.type === "approval_end" && item.ended.decision ? DECISION[item.ended.decision] : "decided";
    return <p className="approval-line" data-part="approval" data-id={id} data-state="done">{name} {decision}</p>;
  }
  const command = toolSummary({ tool_call, view } as ToolItem);
  return <section className="approval" data-part="approval" data-id={id} data-state="pending" role="status" aria-label={`Waiting for approval to run ${name}`}>
    <header><span className="attention">approval needed</span><span>{name}</span></header>
    {command && <pre className="approval-command"><code>{command}</code></pre>}
    <p>Waiting for approval to run {name}.</p>
    <ApprovalActions requestId={item.request.request_id} tool={name} />
  </section>;
}

// web-next has no child-run view yet, so the row only reads; fulcrum's own row would say "details unavailable".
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

// a steer zeta has not read yet is the composer's "next step" row: it shows here once zeta settles it (read or dropped)
function UserRow({ id }: { id: string }) {
  const pending = useItemSelector(id, (item) => item?.type === "user" && item.event.type === "user_message" && item.event.mode === "steer" && !item.event.delivery_status);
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
export function ReadOnlyTranscript({ store, loadMedia, sessionId, cwd, initialViewport }: {
  store: ReturnType<typeof createRunStore>; loadMedia?: ComponentProps<typeof RunProvider>["loadMedia"]; sessionId: string; cwd: string | null;
  /** where a new store opens; without it, at the newest message */
  initialViewport?: TimelineViewport;
}) {
  return <div className="transcript">
    <RunProvider store={store} loadMedia={loadMedia}><ToolDisclosure sessionId={sessionId} cwd={cwd}>
      <Timeline renderers={readRenderers} virtual initialViewport={initialViewport} aria-label="transcript" />
      <TurnActivity />
    </ToolDisclosure></RunProvider>
  </div>;
}
