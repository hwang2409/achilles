import { useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import type { ZetaClient } from "@fulcrum/zeta";
import { AggregateSkeleton, AggregateView } from "./AggregateViews";
import { formatAgo, formatHour } from "./format";
import { EnumListbox } from "../page/EnumListbox";
import { Overview, OverviewSkeleton } from "./Overview";
import { browserEnv, RANGES, useTelemetryReads, type Loaded, type Range, type Tab } from "./reads";
import { DetailLoading, DetailNotice, SESSION_LIST, SessionBackLink, SessionDetail } from "./SessionDetail";
import { Sessions } from "./Sessions";
import { ShellDockSlot } from "../surface/ModuleState";
import { supportsFeature, TELEMETRY_FEATURE } from "../zeta/connection";
import { telemetryProblem, type TelemetryProblem } from "./telemetry-client";
import type { TelemetryStatus } from "./telemetry-types";
import "./telemetry.css";
import { TelemetrySwitch, type TelemetryControl } from "./TelemetrySwitch";
import { Button, ButtonLink } from "../surface/Button";
import { Tabs } from "../surface/Tabs";
import { telemetryRoute } from "../surface/routes";

const BASE = telemetryRoute.path;
const TABS: { tab: Tab; href: string }[] = [
  { tab: "overview", href: BASE },
  { tab: "sessions", href: SESSION_LIST },
  { tab: "models", href: `${BASE}/models` },
  { tab: "tools", href: `${BASE}/tools` },
  { tab: "errors", href: `${BASE}/errors` },
];
const tabOf = (path: string): Tab => (path.startsWith(`${SESSION_LIST}/`) ? "sessions" : TABS.find((item) => item.href === path)?.tab ?? "overview");
/** The session id of `<sessions>/:id`, else null. */
const sessionOf = (path: string) => path.startsWith(`${SESSION_LIST}/`) && /^[^/]+$/.test(path.slice(SESSION_LIST.length + 1)) ? path.slice(SESSION_LIST.length + 1) : null;

/** The telemetry pages: one read-only view of zeta's telemetry over the page's live connection. */
export function TelemetryModule({ client, pathname, control }: { client: ZetaClient; pathname: string; control: TelemetryControl }) {
  const [path, setPath] = useState(pathname);
  useEffect(() => setPath(pathname), [pathname]);
  useEffect(() => {
    const back = () => setPath(location.pathname);
    window.addEventListener("popstate", back);
    return () => window.removeEventListener("popstate", back);
  }, []);
  const tab = tabOf(path);
  const go = (event: MouseEvent<HTMLAnchorElement>, href: string) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
    event.preventDefault();
    if (href !== location.pathname) history.pushState(null, "", href);
    setPath(href);
  };
  const tabs = (
    <Tabs label="telemetry views" navigate={go} tabs={TABS.map((item) => ({ path: item.href, label: item.tab[0].toUpperCase() + item.tab.slice(1), current: item.tab === tab }))} />
  );
  if (!supportsFeature(client, TELEMETRY_FEATURE)) {
    const stateFeature = "state_read_v1";
    return (
      <section className="module-frame">{HEADER}<ShellDockSlot /><TelemetrySwitch client={client} control={control} recording={null} /><div className="telemetry-placeholder">
        <section className="telemetry-notice">
          <p className="telemetry-eyebrow" role="status">Needs a newer zeta</p>
          <h1>This zeta can't show telemetry yet</h1>
          <p className="telemetry-lead">Update zeta, then restart it. Achilles connects again by itself. Chats, pages and agents still work.</p>
          <details className="ui-details"><summary>Details</summary>
            <dl>
              <dt>zeta serve</dt><dd>connected{client.protocolVersion && ` · protocol ${client.protocolVersion}`}</dd>
              <dt><code>{TELEMETRY_FEATURE}</code></dt><dd className="telemetry-warn"><span aria-hidden="true">■ </span>not offered</dd>
              <dt><code>{stateFeature}</code></dt>
              {supportsFeature(client, stateFeature) ? <dd>offered</dd> : <dd className="telemetry-warn"><span aria-hidden="true">■ </span>not offered · projects also off</dd>}
            </dl>
          </details>
          <div className="telemetry-actions">
            <button type="button" onClick={() => location.reload()}>Check again</button>
            <a href="/">Back to chats</a>
          </div>
        </section>
      </div></section>
    );
  }
  const detail = sessionOf(path);
  if (detail && !/^[a-f0-9]{32}$/.test(detail)) return <Frame top={<TelemetrySwitch client={client} control={control} recording={null} />} tabs={tabs} detail><DetailNotice back={(event) => go(event, SESSION_LIST)} title="Not found">This link does not point to a chat or agent.</DetailNotice></Frame>;
  return <TelemetryPages client={client} control={control} tab={tab} tabs={tabs} go={go} sessionId={detail} />;
}

// shortcut: zeta has no "recording now" field yet (zeta lane Z2). a successful export to this serve's receiver means
// some zeta records now; nothing else tells, so the rest is unknown. read zeta's own field when it ships.
const recordingOf = (status: TelemetryStatus | undefined) => status?.receiver === "ready" && status.last_export === "ok" ? true : null;

function TelemetryPages({ client, control, tab, tabs, go, sessionId }: { client: ZetaClient; control: TelemetryControl; tab: Tab; tabs: ReactNode; sessionId: string | null; go: (event: MouseEvent<HTMLAnchorElement>, href: string) => void }) {
  const [chart, setChart] = useState<"calls" | "tokens">("calls");
  const [trace, setTrace] = useState<{ sessionId: string; id: string }>();
  useEffect(() => setTrace(undefined), [sessionId]);
  const traceId = trace?.sessionId === sessionId ? trace.id : null;
  const detail = useMemo(() => sessionId ? { sessionId, traceId } : undefined, [sessionId, traceId]);
  const reads = useTelemetryReads(client, tab, browserEnv, detail);
  const { data, shown, range } = reads;
  const seen = useSeenFilters(data);
  const status = data?.status;
  const problem = reads.error === undefined ? null : telemetryProblem(reads.error);
  // the switch shows the saved choice; this page shows whatever zeta recorded, on or off. no data at all: what it records
  const top = <TelemetrySwitch client={client} control={control} recording={recordingOf(status)} />;
  if (problem?.kind === "off") return <Frame top={top}><NothingRecorded /></Frame>;

  if (sessionId) {
    const back = (event: MouseEvent<HTMLAnchorElement>) => go(event, SESSION_LIST);
    const reply = shown?.data.tab === "detail" ? shown.data : undefined;
    const missingTrace = problem?.code === "trace_not_found";
    return <Frame top={top} detail tools={<Tools status={reply?.status} refreshing={reads.phase === "refreshing"} refresh={reads.refresh} />} tabs={tabs}>
      {missingTrace ? <section className="tm-banner" role="alert"><div><h2>Step list not found</h2><p>It may have expired.{reply && " Showing the last data there is."}</p></div><Button onClick={traceId ? () => setTrace(undefined) : reads.refresh}>{traceId ? "Show the latest" : "Try now"}</Button></section>
        : problem && <FailedBanner problem={problem} updatedAt={reply ? reads.updatedAt : undefined} retrying={reads.retrying} retry={reads.refresh} />}
      {reply ? <div className={shown?.stale ? "tm-stale" : undefined} aria-busy={shown?.stale && !problem || undefined}><SessionDetail key={sessionId} data={reply} sessionId={sessionId} back={back} chooseTrace={(id) => setTrace({ sessionId, id })} /></div>
        : problem ? <div className="td-state"><SessionBackLink back={back} /></div> : <DetailLoading back={back} />}
    </Frame>;
  }
  const banner = problem && <FailedBanner problem={problem} updatedAt={shown ? reads.updatedAt : undefined} retrying={reads.retrying} retry={reads.refresh} />;
  return (
    <Frame top={top} tools={<Tools status={status} refreshing={reads.phase === "refreshing"} range={range} chooseRange={reads.chooseRange} refresh={reads.refresh} />} tabs={tabs}>
      {banner}
      {shown
        ? <ShownView reads={reads} shown={shown} busy={!problem} chart={chart} setChart={setChart} seen={seen} go={go} />
        : <Loading tab={tab} range={range} quiet={!!problem} />}
    </Frame>
  );
}

type Reads = ReturnType<typeof useTelemetryReads>;

/** Labels come from the ask the shown reply answers; while a newer ask loads, the old reply stays, dimmed. */
function ShownView({ reads, shown, busy, chart, setChart, seen, go }: { reads: Reads; shown: NonNullable<Reads["shown"]>; busy: boolean; chart: "calls" | "tokens"; setChart: (chart: "calls" | "tokens") => void; seen: ReturnType<typeof useSeenFilters>; go: (event: MouseEvent<HTMLAnchorElement>, href: string) => void }) {
  if (shown.data.tab === "detail") return null;
  const empty = <NoTelemetryYet rangeLabel={shown.label} widen={reads.range === "24h" ? () => reads.chooseRange("7d") : undefined} />;
  const view = shown.data.tab === "overview"
    ? <Overview overview={shown.data.overview} bucket={shown.bucket} chart={chart} setChart={setChart} empty={empty} />
    : shown.data.tab === "sessions" ? <Sessions page={shown.data.page} total={shown.data.total} open={go} query={reads.query} shown={shown.data.ask.query} rangeLabel={shown.label} profiles={seen.profiles} models={seen.models} setFilters={reads.setFilters} next={reads.next} previous={reads.previous} empty={empty} />
    : <AggregateView key={shown.data.tab} data={shown.data} reads={reads} bucket={shown.bucket} label={shown.label} open={go} empty={empty} />;
  return <div className={shown.stale ? "tm-stale" : undefined} aria-busy={shown.stale && busy ? true : undefined}>{view}</div>;
}

function Loading({ tab, range, quiet }: { tab: Tab; range: Range; quiet: boolean }) {
  return <>{!quiet && <p className="tm-loading" role="status"><span aria-hidden="true" className="tm-mark">□ </span>Loading the {RANGES[range].label}…</p>}{tab === "overview" ? <OverviewSkeleton /> : tab !== "sessions" && <AggregateSkeleton tab={tab} /> }</>;
}

/** Filter choices come from the sessions seen so far; zeta has no list of profiles or models yet. */
function useSeenFilters(data: Loaded | undefined) {
  const seen = useRef({ profiles: new Set<string>(), models: new Set<string>() });
  if (data?.tab === "sessions") for (const session of data.page.items) {
    if (session.profile) seen.current.profiles.add(session.profile);
    if (session.model) seen.current.models.add(session.model);
  }
  return { profiles: [...seen.current.profiles].sort(), models: [...seen.current.models].sort() };
}

const RANGE_KEYS = Object.keys(RANGES) as Range[];
const sentence = (label: string) => label[0]!.toUpperCase() + label.slice(1);
const RANGE_LABELS = RANGE_KEYS.map((key) => sentence(RANGES[key].label));

function Tools({ status, refreshing, range, chooseRange, refresh }: { status?: TelemetryStatus; refreshing: boolean; range?: Range; chooseRange?: (range: Range) => void; refresh: () => void }) {
  return (
    <div className="tm-tools">
      {status && <ReceiverMark status={status} />}
      {refreshing && <span className="tm-refreshing" role="status">Refreshing…</span>}
      {range && chooseRange && <div className="tm-range">
        <EnumListbox label="Time range" value={sentence(RANGES[range].label)} options={RANGE_LABELS} onChange={(label) => chooseRange(RANGE_KEYS[RANGE_LABELS.indexOf(label)]!)} />
      </div>}
      <Button className="tm-refresh" onClick={refresh}><span aria-hidden="true">↻ </span>Refresh</Button>
    </div>
  );
}

/** Only the interior: the achilles shell draws the sidebar, top bar, and route title around it. */
// the same page header as every other route; the read-only notice sits under it
const HEADER = <header className="ui-page-header"><h1>Telemetry</h1></header>;

function Frame({ top, tools, tabs, children, detail }: { top: ReactNode; tools?: ReactNode; tabs?: ReactNode; children: ReactNode; detail?: boolean }) {
  return (
    <div className={detail ? "module-frame telemetry-module tm-detail-frame" : "module-frame telemetry-module"}>
      {HEADER}
      <ShellDockSlot />
      {top}
      {tabs && <div className="tm-tabs-row">{tabs}{tools}</div>}
      <main className="tm-main">{children}</main>
    </div>
  );
}

const RECEIVER: Record<TelemetryStatus["receiver"], { text: string; tone: string }> = {
  ready: { text: "Collecting", tone: "ok" },
  starting: { text: "Starting", tone: "warn" },
  stopped: { text: "Stopped", tone: "muted" },
  error: { text: "Not working", tone: "danger" },
};

function ReceiverMark({ status }: { status: TelemetryStatus }) {
  const failing = status.receiver === "ready" && status.last_export === "error";
  const { text, tone } = failing ? { text: "Not saving new data", tone: "danger" } : RECEIVER[status.receiver];
  return (
    <span className="tm-receiver">
      <span aria-hidden="true" className={`tm-mark tm-${tone}`}>{tone === "danger" ? "▲" : "■"}</span>
      <span className="tm-receiver-text">{text}</span>
      {status.last_export_ns !== null && <span className="tm-dim" title="Last saved"><span className="tm-receiver-text"> · </span>{formatAgo(status.last_export_ns)}</span>}
    </span>
  );
}

const FAILURE_TITLES: Record<string, string> = {
  receiver_unavailable: "Telemetry collection stopped",
  state_unavailable: "Zeta is busy",
  stale_state_snapshot: "Telemetry changed while reading",
  corrupt_state: "Saved telemetry is damaged",
  result_too_large: "Too much telemetry to show at once",
};

/** One failure rule: keep the last good numbers, dim them, and say how old they are. */
function FailedBanner({ problem, updatedAt, retrying, retry }: { problem: TelemetryProblem; updatedAt?: number; retrying: boolean; retry: () => void }) {
  const title = (problem.code && FAILURE_TITLES[problem.code]) ?? "Telemetry could not be read";
  return (
    <section className="tm-banner" role="alert">
      <div>
        <h2>{title}</h2>
        <p>
          {updatedAt !== undefined ? <>Showing data from {formatHour(updatedAt * 1e6)} · {formatAgo(updatedAt * 1e6).replace(" ago", " old")}</> : problem.message}
          {retrying && " · trying again every 5 s"}
        </p>
      </div>
      <Button className="tm-retry" variant="danger" onClick={retry}>Try now</Button>
    </section>
  );
}

/** No telemetry database yet: what telemetry gives you, and what it records. */
function NothingRecorded() {
  return (
    <section className="tm-intro">
      <p className="tm-intro-lead">With telemetry on, this page shows how long chats take, how many tokens they use, and which steps fail.</p>
      <div className="tm-records">
        <div><h2>Records</h2><ul><li>How long each step takes</li><li>Model and token counts</li><li>Tool names and sizes</li><li>Error types</li></ul></div>
        <div><h2>Never records</h2><ul><li>What you or the agents write</li><li>Reasoning</li><li>Tool inputs or results</li><li>Error messages or environment values</li></ul></div>
      </div>
    </section>
  );
}

/** `/telemetry/sessions/:id` until the session detail view lands. */
function NoTelemetryYet({ rangeLabel, widen }: { rangeLabel: string; widen?: () => void }) {
  return (
    <section className="tm-empty">
      <h1>No telemetry in the {rangeLabel}</h1>
      <p>A chat or agent shows here a few seconds after it finishes a reply.</p>
      <div className="tm-actions">
        <ButtonLink variant="primary" href="/">New chat</ButtonLink>
        {widen && <Button onClick={widen}>Last 7 days</Button>}
      </div>
    </section>
  );
}
