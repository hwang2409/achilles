import { createContext, useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { GenericBody, ToolResultBlocks, useItem, type ToolBodyProps } from "@fulcrum/react";
import { ToolSummaryBody, toolArgumentSummary, toolErrorLine, toolPrimaryArgument } from "./ToolSummary";
import { toolPhraseParts } from "./toolPhrase";

const OpenTools = createContext<Set<string> | null>(null);
const SessionCwd = createContext<string | null>(null);

// Rows may remount during virtual scrolling or replay; disclosure belongs to the open chat.
export function ToolDisclosure({ sessionId, cwd = null, children }: { sessionId: string; cwd?: string | null; children: ReactNode }) {
  const open = useMemo(() => new Set<string>(), [sessionId]);
  return <OpenTools.Provider value={open}><SessionCwd.Provider value={cwd}>{children}</SessionCwd.Provider></OpenTools.Provider>;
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
function useOneTabStop(shown: boolean) {
  const ref = useRef<HTMLDetailsElement>(null);
  useLayoutEffect(() => {
    const row = ref.current?.closest<HTMLElement>("[data-virtual-id]");
    if (!row) return;
    const demote = () => { if (row.tabIndex !== -1) row.tabIndex = -1; };
    demote();
    const watch = new MutationObserver(demote);
    watch.observe(row, { attributes: true, attributeFilter: ["tabindex"] });
    return () => watch.disconnect();
  }, [shown]);
  return ref;
}

export function CompactTool({ id }: { id: string }) {
  const choices = useContext(OpenTools);
  const cwd = useContext(SessionCwd);
  const item = useItem(id);
  const ref = useOneTabStop(item?.type === "tool");
  const [open, setOpen] = useState(() => choices?.has(id) ?? false);
  const [opened, setOpened] = useState(open);
  if (item?.type !== "tool") return null;
  const state = item.canceled ? "canceled" : item.is_error ? "error" : item.active ? "streaming" : "done";
  const approval = item.approval?.type === "approval_end" ? item.approval.decision : undefined;
  // a finished call is quiet: no mark, no word. a decision (denied, canceled) is a word; running and failed are a mark.
  const status = approval === "deny" ? "Denied" : state === "canceled" ? "Canceled" : undefined;
  const name = item.tool_call.name.trim().slice(0, 260) || "unnamed tool";
  const phrase = toolPhraseParts(name, item.tool_call.arguments);
  const summary = toolArgumentSummary(item, cwd);
  const primary = toolPrimaryArgument(item);
  // fulcrum's shell body prints a command itself once it is too long for a header (72 characters or a line break)
  const detail = item.view?.kind === "shell" && primary && (primary.length > 72 || primary.includes("\n")) ? undefined : primary;
  const duration = item.view?.durationMs;
  return <details ref={ref} className="compact-tool" open={open} data-part="tool" data-kind="tool" data-id={id} data-tool={name} data-tool-view={item.view?.kind} data-state={state}>
      <summary data-part="tool-header" title={summary || undefined} onClick={(event) => {
        event.preventDefault();
        if (open) choices?.delete(id); else choices?.add(id);
        if (!open) setOpened(true);
        setOpen(!open);
      }}>
        <span data-part="tool-phrase">{phrase.verb}{phrase.object && <> <span data-part="tool-object" data-code={phrase.code ? "" : undefined}>{phrase.object}</span></>}</span>
        {state === "streaming" && approval !== "deny" ? <span data-part="tool-status" data-status="running" role="img" aria-label="Running" />
          : state === "error" && approval !== "deny" ? <span data-part="tool-status" data-status="failed" role="img" aria-label="Failed"><svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true"><circle cx="6" cy="6" r="5.25" fill="none" stroke="currentColor" strokeWidth="1.5" /><path d="M6 3.25v3.5M6 8.25v.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg></span>
          : status && <span data-part="tool-status" data-status={status.toLowerCase()}>{status}</span>}
        {state === "error" && !open && <span className="compact-tool-error">{toolErrorLine(item.output)}</span>}
      </summary>
      {opened && <div data-part="tool-body">
          {(detail || duration !== undefined) && <p data-part="tool-detail">
            {detail && <span data-part="tool-argument">{detail}</span>}
            {duration !== undefined && <span data-part="tool-duration">took {duration < 1000 ? `${Math.round(duration)} ms` : `${(duration / 1000).toFixed(1)} s`}</span>}
          </p>}
          {item.output.omission && !item.output.omission.whole && <p data-part="tool-gap" data-cut="">{item.output.omission.bytes} bytes not kept from the middle of this output</p>}
          <ToolSummaryBody item={item} output={item.output} state={state} />
          {item.result?.finalContent && <section data-part="tool-final-result" aria-label="final result"><span data-part="block-label">final result</span><GenericBody item={item} output={item.result.finalContent} state={state} /></section>}
          {item.result?.blocks?.length ? <ToolResultBlocks id={id} blocks={item.result.blocks.map((block) => block.text ? { ...block.metadata, text: readText(block.text) } : block.metadata)} /> : null}
      </div>}
  </details>;
}
