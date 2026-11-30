import { useState, type MouseEvent, type ReactNode, type Ref, type RefObject } from "react";
import { ModuleState } from "../surface/ModuleState";
import { Tabs } from "../surface/Tabs";
import { OBSERVER_READ_REASON } from "../zeta";
import { connectionsRoute, surfaceHref } from "../surface/routes";
import { mcpScopes, type McpReads, type McpRow, type McpScope } from "./mcpReads";
import { needsProjectTrust, type McpTestResult } from "./mcpOwner";
import { Button } from "../surface/Button";

const LIST = connectionsRoute.path;
const labels = {
  configured: "configured", disabled: "off", "pending trust": "Needs trust",
  "skipped-missing-env": "missing configured environment", malformed: "invalid definition",
};
const statusOf = (row: McpRow) => row.status !== "malformed" && needsProjectTrust(row) ? "pending trust" : row.status;
const transportOf = (row: McpRow) => row.config.transport === "stdio" ? "local command"
  : row.config.transport === "streamable-http" ? "remote HTTP" : "not available";
const detailPath = (row: McpRow) => `${LIST}/${row.scope}/${encodeURIComponent(row.name)}`;
// the list's scope lives in the address: /connections, /connections/user, /connections/project. a detail is always
// /connections/<scope>/<name>, two segments, so a connection named "user" or "project" never reads as a scope
export const scopePath = (scope: McpScope) => scope === "effective" ? LIST : `${LIST}/${scope}`;
export const scopeOf = (path: string): McpScope | null => {
  const match = /^\/(?:(user|project)\/?)?$/.exec(path.startsWith(LIST) ? path.slice(LIST.length) || "/" : "-");
  return match ? (match[1] as McpScope | undefined) ?? "effective" : null;
};
// The one place that decides "not loaded" vs a known count. mcp_server_list is a disk view: its tool_count is
// always 0 at zeta f5efa62d, so only a test in this tab knows the count. read a known list count here once zeta sends one.
const knownToolCount = (tested: McpTestResult | null) => tested?.status === "ok" ? tested.toolCount : null;

type Snapshot = NonNullable<ReturnType<McpReads["snapshot"]>>;
type ViewProps = {
  row: McpRow | null | undefined;
  detailOpen: boolean;
  offline: boolean;
  shadows: (row: McpRow) => string | null;
  go: (event: MouseEvent<HTMLAnchorElement>, path: string) => void;
  failure: (failure: Failure, project: boolean) => ReactNode;
};

export function ConnectionList({ snapshot, scope, activeScope, row, detailOpen, offline, shadows, go, failure, addConnection }: ViewProps & {
  snapshot: Snapshot; scope: McpScope; activeScope: RefObject<HTMLAnchorElement | null>; addConnection?: () => void;
}) {
  const list = snapshot[scope];
  const rows = "rows" in list ? list.rows : [];
  return <section className="mcp-list" aria-label="configured connections">
    <div className="mcp-list-head">
      <Tabs label="connection scope" currentRef={activeScope} tabs={mcpScopes.map((view) => ({ path: scopePath(view), current: scope === view,
        label: <>{view[0].toUpperCase() + view.slice(1)} {"rows" in snapshot[view] ? null : <span aria-label="unavailable">—</span>}</> }))} />
    </div>
    {list && "failure" in list ? failure(list.failure, scope === "project")
      : rows.length === 0 ? <ModuleState kind="empty" title="No connections yet" detail="Add a connection to make its tools available in new sessions." action={addConnection && { label: "Add connection", run: addConnection }} />
      : <ul className="mcp-rows">{rows.map((item) => {
        const current = row?.name === item.name && row.scope === item.scope;
        const contents = <><span className="mcp-row-title"><strong title={item.name}>{item.name}</strong><small>{item.scope} · {transportOf(item)}{shadows(item) && ` · ${shadows(item)}`}</small></span>
          <Status row={item} /></>;
        const next = detailPath(item);
        return <li key={next} data-current={current}>
          {offline ? <span className="mcp-row">{contents}</span> : <a className="mcp-row" href={surfaceHref(next)} aria-current={current && detailOpen ? "page" : undefined} onClick={(event) => go(event, next)}>{contents}</a>}
        </li>;
      })}</ul>}
  </section>;
}

export function ConnectionDetail({ row, detailOpen, offline, heading, shadows, detailList, project, go, failure, tested, back, children }: ViewProps & {
  back: string; heading: Ref<HTMLHeadingElement>; detailList: Snapshot[McpScope] | null | undefined; project: boolean; tested: McpTestResult | null; children: ReactNode;
}) {
  return <section className="mcp-detail" aria-label="connection detail">
    {!offline && detailOpen && <a className="mcp-back" href={surfaceHref(back)} onClick={(event) => go(event, back)}>‹ back to connections</a>}
    <header className="mcp-detail-head">
      {row ? <div><h2 ref={heading} tabIndex={-1}>{row.name}</h2>
        <p className="mcp-detail-meta"><Status row={row} /><span>{row.scope === "user" ? "User" : "Project"} scope{shadows(row) ? ` (${shadows(row)})` : ""}</span></p></div>
        : detailOpen ? <h2 ref={heading} tabIndex={-1}>connection detail</h2> : null}
      {children}
    </header>
    {row ? <ConnectionFields row={row} tools={knownToolCount(tested)} /> : detailOpen && (detailList && "failure" in detailList ? failure(detailList.failure, project)
      : <ModuleState kind="empty" title="connection not found" detail="choose a connection from the list" />)}
  </section>;
}

function Status({ row }: { row: McpRow }) {
  const status = statusOf(row);
  return <span className="mcp-status" data-status={status}>{labels[status]}</span>;
}

function ConnectionFields({ row, tools }: { row: McpRow; tools: number | null }) {
  const config = row.config;
  return <>
    <div className="mcp-rule"><h3>Configuration</h3></div>
    <dl>
      <dt>transport</dt><dd>{transportOf(row)}</dd>
      {config.transport === "stdio" && <>
        <dt>command</dt><dd>{config.commandProvided ? "local command provided (redacted)" : "not provided"}</dd>
        <dt>arguments</dt><dd>{config.args}</dd>
      </>}
      {config.transport === "streamable-http" && <>
        <dt>URL</dt><dd>{config.urlProvided ? "remote URL provided (redacted)" : "not provided"}</dd>
        <dt>headers</dt><dd>{config.headers} {config.headers === 1 ? "header" : "headers"} provided{config.headers > 0 && " (redacted)"}</dd>
      </>}
      <dt>environment</dt><dd>{config.env} environment {config.env === 1 ? "value" : "values"} provided{config.env > 0 && " (redacted)"}</dd>
      <dt>trust</dt><dd>{row.trusted ? "trusted" : "not trusted"}</dd>
      {config.oauth && <>
        <dt>client secret</dt><dd>{config.oauth.secretProvided ? "provided (redacted)" : "not provided"}</dd>
      </>}
    </dl>
    <div className="mcp-rule"><h3>{tools === null ? "Tools" : `Tools (${tools})`}</h3></div>
    {tools === null ? <ModuleState kind="empty" title="tools not loaded" detail="test connection lists its tools" />
      : tools === 0 && <ModuleState kind="empty" title="No tools reported" detail="Zeta has not reported any tools for this connection." />}
  </>;
}

export type Failure = Extract<NonNullable<ReturnType<McpReads["snapshot"]>>[McpScope], { failure: unknown }>["failure"];
export function FailedRead({ failure, project, retry, reading, offline }: { failure: Failure; project: boolean; retry: () => void; reading: boolean; offline: boolean }) {
  const [copied, setCopied] = useState("");
  const copy = async () => {
    try { await navigator.clipboard.writeText(JSON.stringify(failure)); setCopied("details copied"); }
    catch { setCopied("could not copy details"); }
  };
  if (failure.reason === "observer") return <div className="mcp-failure"><ModuleState kind="observer" title={OBSERVER_READ_REASON} /></div>;
  return <div className="mcp-failure">
    <ModuleState kind="failed" title="zeta could not read mcp configuration" detail={project ? "zeta’s current project is unavailable or its configuration could not be read."
      : failure.reason === "operation_busy" ? "zeta is busy. try again." : "retry to read the current configuration from disk."} />
    {!offline && <div className="mcp-failure-actions">
      <Button variant="primary" onClick={retry} disabled={reading}>{reading ? "Reading…" : "Retry"}</Button>
      <Button onClick={() => void copy()}>Copy details</Button>
      <span role="status">{copied}</span>
    </div>}
  </div>;
}
