import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import type { ZetaClient } from "@fulcrum/zeta";
import { readSessionTitles } from "../sessions/reads";
import { plainTitle } from "../text/plainTitle";
import { Button } from "../surface/Button";
import { ModuleState, ShellDockSlot } from "../surface/ModuleState";
import { surfaceHref } from "../surface/routes";
import { isTerminal } from "./childControls";
import { agentStateWord, span, taskText } from "./doing";
import { ACTIVE_RANK, groupAgentRuns, type RunBranch } from "./groupAgentRuns";
import { supportsFeature } from "../zeta/connection";
import { AGENT_REFRESH_MS, createAgentRunsReader, recoveryFeature, statusChoices, rowKey, sourceNote, unavailable, type AgentFilters, type AgentRun } from "./reads";
import { AgentRunDetail, DoingLine, Elapsed, short, stamp } from "./AgentRunDetail";
import "./agents.css";

export const countText = (count: number, complete: boolean) => complete ? `${count} ${count === 1 ? "agent" : "agents"}` : `Showing ${count}`;
const ago = (ms: number) => ms < 60_000 ? "just now" : `${span(ms)} ago`;
const runHref = (run?: AgentRun) => surfaceHref(run ? `/agents/${encodeURIComponent(run.sessionId)}/${encodeURIComponent(run.runId)}` : "/agents");

function selection() {
  const [, , root, run, ...extra] = location.pathname.split("/");
  if (!root && !run && !extra.length) return {};
  if (!root || !run || extra.length) return { invalid: true };
  try { return { id: rowKey(decodeURIComponent(root), decodeURIComponent(run)) }; }
  catch { return { invalid: true }; }
}

export function AgentsModule({ client, connecting, retry, readRuns = createAgentRunsReader }: {
  client: ZetaClient | null; connecting: boolean; retry: () => void; readRuns?: (client: ZetaClient) => ReturnType<typeof createAgentRunsReader>;
}) {
  const reader = useMemo(() => client ? readRuns(client) : undefined, [client]);
  const [snapshot, setSnapshot] = useState<ReturnType<NonNullable<typeof reader>["snapshot"]>>({ refreshing: true });
  const [titles, setTitles] = useState<ReadonlyMap<string, string>>(new Map());
  const [filters, setFilters] = useState<AgentFilters>({});
  const [refreshRequest, requestRefresh] = useState(0);
  const [roots, setRoots] = useState<string[]>([]);
  const [query, setQuery] = useState("");
  // a chat's group the user opened or closed; the others follow the default (see laneOpen)
  const [toggled, setToggled] = useState<ReadonlyMap<string, boolean>>(new Map());
  const laneIds = useId();
  const [{ id, invalid }, setSelection] = useState(selection);
  const rowRefs = useRef(new Map<string, HTMLAnchorElement>());
  const search = useRef<HTMLInputElement>(null);
  const back = useRef<HTMLAnchorElement>(null);
  const restore = useRef<string | undefined>(undefined);
  const moveFocus = useRef(false);
  useEffect(() => {
    if (!reader) return;
    return reader.subscribe(() => {
      const next = reader.snapshot();
      setSnapshot((old) => next.refreshing && !next.report ? { ...next, report: old.report } : next);
      if (next.report) setRoots((old) => [...new Set([...old, ...next.report!.rows.map((row) => row.sessionId)])]);
    });
  }, [reader]);
  useEffect(() => {
    if (!reader) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let active = true;
    const run = () => {
      clearTimeout(timer);
      void reader.refresh(filters).finally(() => {
        clearTimeout(timer);
        if (active) timer = setTimeout(() => { if (!document.hidden) run(); }, AGENT_REFRESH_MS);
      });
    };
    const onFocus = () => { if (!document.hidden && !reader.snapshot().refreshing && !reader.snapshot().paging) run(); };
    run();
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    return () => { active = false; clearTimeout(timer); reader.stop(); window.removeEventListener("focus", onFocus); document.removeEventListener("visibilitychange", onFocus); };
  }, [reader, filters, refreshRequest]);
  useEffect(() => {
    if (!client) return;
    const abort = new AbortController();
    void readSessionTitles(client, abort.signal).then((names) => { if (!abort.signal.aborted) setTitles(names); }, () => {});
    return () => abort.abort();
  }, [client]);
  useEffect(() => {
    const pop = () => { moveFocus.current = true; setSelection(selection()); };
    window.addEventListener("popstate", pop);
    return () => window.removeEventListener("popstate", pop);
  }, []);
  const follow = (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.defaultPrevented || event.button !== 0 || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
    event.preventDefault();
    const url = event.currentTarget.getAttribute("href")!;
    if (url === location.pathname + location.search) return;
    if (!event.currentTarget.dataset.back) history.pushState({ agentsList: !id || history.state?.agentsList === true }, "", url);
    else if (history.state?.agentsList === true) { history.back(); return; }
    else history.replaceState(null, "", url);
    moveFocus.current = true;
    setSelection(selection());
  };
  useLayoutEffect(() => {
    if (moveFocus.current) {
      moveFocus.current = false;
      if (id || invalid) back.current?.focus();
      else ((restore.current && rowRefs.current.get(restore.current)) || search.current)?.focus();
    }
    if (id) restore.current = id;
  }, [id, invalid]);

  const { report, warning, refreshing, paging, unsupported } = snapshot;
  // the list refreshes every 30 s: say when it is from only once it is older than that, or zeta is offline
  const stale = !!report && (!client || !!warning || Date.now() - report.reportedAt > 2 * AGENT_REFRESH_MS);
  const rows = report?.rows ?? [];
  const byId = new Map(rows.map((row) => [rowKey(row.sessionId, row.runId), row]));
  const chosen = id ? byId.get(id) : undefined;
  const linkedRoot = id ? (JSON.parse(id) as [string, string])[0] : undefined;
  // read the run's own chat before saying it is missing; a complete read of that chat without it means it is gone
  const missing = !!id && !chosen && !!report && report.complete && report.filters.root === linkedRoot && !report.filters.status;
  // a link to a run (a session's child list, a sub-agent card) may name a chat whose runs are not in this read:
  // read that chat's runs, once per link, so the detail opens
  const followed = useRef(new Set<string>());
  useEffect(() => {
    if (!id || !linkedRoot || !report || refreshing || byId.has(id) || followed.current.has(id)) return;
    followed.current.add(id);
    if (filters.root !== linkedRoot || filters.status) setFilters({ root: linkedRoot });
  });
  const parent = chosen?.parentRunId ? byId.get(rowKey(chosen.sessionId, chosen.parentRunId)) : undefined;
  const matches = query.trim().toLowerCase();
  const shown = matches ? rows.filter((row) => [row.agentType, row.description, row.runId, titles.get(row.sessionId)].some((value) => value?.toLowerCase().includes(matches))) : rows;
  const lanes = groupAgentRuns(shown);
  const noAgents = !rows.length && !matches && !report?.filters.status && !report?.filters.root && report?.complete && !report.omitted;
  // a group opens by itself when a run in it needs the user or works, holds the chosen run, matches a search, or is
  // small; a big finished batch stays one summary line until opened
  const laneOpen = (lane: (typeof lanes)[number], index: number) => toggled.get(lane.sessionId) ??
    (lane.rank <= ACTIVE_RANK || lane.count <= 5 || !!matches || lane.sessionId === chosen?.sessionId || (lanes.length === 1 && index === 0));
  const rootTitle = (root: string) => { const title = titles.get(root); return title ? plainTitle(title) : "Untitled chat"; };
  const refresh = () => requestRefresh((value) => value + 1);
  const renderRun = ({ run, depth }: RunBranch) => {
    const key = rowKey(run.sessionId, run.runId);
    return <li key={key} className="agents-branch" style={{ marginInlineStart: `${Math.min(depth, 5) * 1.15}em` }}>
      <a ref={(element) => { if (element) rowRefs.current.set(key, element); else rowRefs.current.delete(key); }} className="agents-row" href={runHref(run)} onClick={follow} aria-current={id === key ? "page" : undefined} data-status={run.status} data-nested={depth > 0}>
        <div className="agents-row-copy">
          <span className="agents-row-title">{taskText(run) || (run.agentType !== "general" && run.agentType) || short(run.runId)}</span>
          <small>{run.agentType && run.agentType !== "general" && <span className="agents-profile">{run.agentType}</span>}<DoingLine row={run} /></small>
        </div>
        {isTerminal(run.status) && run.finishedAt !== undefined ? <span className="agents-elapsed" title={new Date(run.finishedAt).toLocaleString()}>{ago(Date.now() - run.finishedAt)}</span> : <Elapsed row={run} />}
      </a>
    </li>;
  };
  return <section className="module-frame agents-frame">
    <header className="agents-head ui-page-header"><h1>Agents</h1>{report && stale && <span>Updated <time dateTime={new Date(report.reportedAt).toISOString()}>{stamp(report.reportedAt)}</time></span>}</header>
    <ShellDockSlot />
    {!report ? <div className="module-body">
      {!client ? connecting ? <ModuleState kind="loading" title="Connecting to zeta" /> : <ModuleState kind="offline" title="Could not connect to zeta" detail="Retrying automatically." action={{ label: "Retry now", run: retry }} />
        : unsupported ? <ModuleState kind="unsupported" title={unavailable} />
        : warning && !refreshing ? <ModuleState kind="failed" title="Could not load agents" detail={warning} action={{ label: "Retry now", run: refresh }} />
        : <ModuleState kind="loading" title="Loading agents" />}
    </div> : <>
      {(!client || (warning && !refreshing)) && <p className="agents-notice" role="status">{!client ? <>Zeta is offline. This list may be out of date. <Button variant="ghost" onClick={retry}>Retry now</Button></> : `Could not refresh: ${warning}`}</p>}
      <div className="agents-split" data-detail={!!id || !!invalid}>
        <section className="agents-catalog" aria-label="agent run catalog">
          <div className="agents-filters">
            <input ref={search} type="search" aria-label="Search agents" placeholder="Search agents…" value={query} onChange={(event) => setQuery(event.target.value)} />
            <div>
              {/* "finishing" is a moment of "Working": one choice per word */}
              <label>State <select value={filters.status ?? ""} disabled={!client} onChange={(event) => setFilters({ ...filters, status: (event.target.value || undefined) as AgentFilters["status"] })}>
                <option value="">All</option>{statusChoices(report.source, !!client && supportsFeature(client, recoveryFeature)).filter((state) => state !== "finishing").map((state) => <option key={state} value={state}>{agentStateWord({ status: state })}</option>)}
              </select></label>
              {roots.length > 1 && report.source !== "attached" && <label>Chat <select value={filters.root ?? ""} disabled={!client} onChange={(event) => setFilters({ ...filters, root: event.target.value || undefined })}>
                <option value="">All chats</option>{[...roots].sort((a, b) => rootTitle(a).localeCompare(rootTitle(b))).map((root) => <option key={root} value={root}>{rootTitle(root)}</option>)}
              </select></label>}
              <Button disabled={!client || refreshing} onClick={refresh}>Refresh</Button>
            </div>
          </div>
          <div className="agents-lane-note">
            <p>{countText(shown.length, report.complete)}{report.omitted ? ` · ${report.omitted} could not be read` : ""}
              {!report.complete && <> · <Button variant="ghost" className="agents-more-inline" disabled={!client || refreshing || paging} onClick={() => void reader?.more()}>{paging ? "Loading more…" : "Load more"}</Button></>}</p>
            {sourceNote[report.source] && <p title={sourceNote[report.source]!}>Some details need a newer zeta</p>}
          </div>
          {!lanes.length && <ModuleState kind="empty" title={noAgents ? "No agents yet" : "No agents match"} />}
          {lanes.map((lane, index) => {
            const open = laneOpen(lane, index);
            const body = `${laneIds}-${index}`;
            return <section className="agents-lane" key={lane.sessionId}>
              <h2><Button variant="ghost" className="agents-lane-head" aria-expanded={open} aria-controls={open ? body : undefined}
                onClick={() => setToggled((old) => new Map(old).set(lane.sessionId, !open))}>
                <span title={titles.get(lane.sessionId) ?? lane.sessionId}>{rootTitle(lane.sessionId)}</span><small>{lane.summary}</small>
              </Button></h2>
              {open && <div id={body}>
                {!!lane.direct.length && <ul>{lane.direct.map(renderRun)}</ul>}
                {!!lane.detached.length && <><h3>Started by an agent not in this list</h3><ul>{lane.detached.map(renderRun)}</ul></>}
              </div>}
            </section>;
          })}
          {!report.complete && <Button className="agents-more" disabled={!client || refreshing || paging} onClick={() => void reader?.more()}>{paging ? "Loading more…" : "Load more"}</Button>}
        </section>
        {(!noAgents || id || invalid || filters.status || filters.root) && <AgentRunDetail chosen={chosen} parent={parent} title={chosen && rootTitle(chosen.sessionId)}
          id={id} invalid={invalid} missing={missing ? linkedRoot : undefined} back={back} follow={follow} client={client}
          reportedAt={report.reportedAt} refreshing={refreshing} refresh={refresh} />}
      </div>
    </>}
  </section>;
}
