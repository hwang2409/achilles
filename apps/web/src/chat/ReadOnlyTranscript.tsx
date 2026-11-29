import type { createRunStore } from "@fulcrum/core";
import { Fallback, RunProvider, SubAgentNavigationProvider, Timeline, useItem, type Renderers, type TimelineViewport } from "@fulcrum/react";
import { useMemo, type ComponentProps } from "react";
import { surfaceHref } from "../surface/routes";
import { ToolDisclosure } from "./CompactTool";
import { renderers } from "./renderers";
import "./transcript.css";
import "./markdown.css";
import "./fulcrum-g1.css";

/** A pending approval as one line: fulcrum's own approval draws approve and deny buttons (disabled ones when zeta sends a reason). */
function ReadApproval({ id }: { id: string }) {
  const item = useItem(id);
  if (item?.type !== "approval" || item.request.type !== "approval_request") return <Fallback id={id} />;
  const name = item.request.tool_call.name.trim().slice(0, 260) || "a tool";
  return <p className="chat-continuation" role="status" data-part="approval" data-id={id} data-state={item.ended ? "done" : "pending"}>
    {item.ended ? `Approval for ${name} decided` : `Waiting for approval to run ${name}. Decide in the chat.`}
  </p>;
}

// no user renderer: fulcrum's default user row has no "branch from here"
const readRenderers: Renderers = { ...renderers, approval: ReadApproval };

/** The chat's transcript without writes: no composer, branch, or approval actions. Its parent must give it a definite height. */
export function ReadOnlyTranscript({ store, loadMedia, sessionId, cwd, initialViewport }: {
  store: ReturnType<typeof createRunStore>; loadMedia?: ComponentProps<typeof RunProvider>["loadMedia"]; sessionId: string; cwd: string | null;
  /** where a new store opens; without it, at the newest message */
  initialViewport?: TimelineViewport;
}) {
  // a sub-agent card opens that child's run on the agents page (the chat opens its agents dialog instead)
  const agents = useMemo(() => ({
    open: (run: string) => location.assign(surfaceHref(`/agents/${encodeURIComponent(sessionId)}/${encodeURIComponent(run)}`)),
    unavailable: () => undefined,
  }), [sessionId]);
  return <div className="transcript">
    <RunProvider store={store} loadMedia={loadMedia}><ToolDisclosure sessionId={sessionId} cwd={cwd}><SubAgentNavigationProvider value={agents}>
      <Timeline renderers={readRenderers} virtual initialViewport={initialViewport} aria-label="transcript" />
    </SubAgentNavigationProvider></ToolDisclosure></RunProvider>
  </div>;
}
