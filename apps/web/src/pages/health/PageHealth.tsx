import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Button } from "../../layout/Button";
import { shellFetch } from "../../shell";
import { CopyButton, healthApi, When } from "./bits";
import { PageSecrets } from "./PageSecrets";
import { WebhookRow, type Webhook } from "./Webhooks";
import "./health.css";

type PageEvent = { id: number; revision: number | null; created_at: string; kind: string; state: "ok" | "error" | "info"; summary: string; detail: string };
type Job = {
  id: string; name: string; status: string; pinned_revision: number; attempt: number; max_attempts: number; trace_id: string;
  error: string | null; message: string | null; logs: string; output_preview: string | null;
  created_at: number; updated_at: number; retried_by: { id: string; status: string } | null;
};
type Schedule = { name: string; job: string; interval_seconds: number | null; cron: string | null; enabled: boolean; last_run_at: string | null; next_run_at: string | null; error: string | null };
type Timeline = { events: PageEvent[]; jobs: Job[]; schedules: Schedule[]; webhooks: Webhook[] };
type Read = { id: string; data: Timeline | null; at: number | null; failed: boolean; missing: boolean };

const POLL_MS = 5_000;
const unread = (id: string): Read => ({ id, data: null, at: null, failed: false, missing: false });
// shortcut: duration runs from enqueue to the last update (the job table has no start time); add started_at if queue waits grow.
const duration = (job: Job) => {
  const seconds = job.updated_at - job.created_at;
  return seconds < 60 ? `${seconds.toFixed(1)} s` : `${Math.round(seconds / 60)} min`;
};
const finished = (job: Job) => ["succeeded", "failed", "cancelled"].includes(job.status);
// routine rows repeat what the job rows show: route answers, job state changes, schedule and webhook enqueues, runner starts
const routine = (item: PageEvent) => item.state !== "error" &&
  (["handler", "job", "schedule", "runner"].includes(item.kind) || (item.kind === "webhook" && item.state === "ok"));
/**
 * The failing jobs, their failed runs (the ones not yet retried; the first opens by default), and the latest non-job error.
 * A job is failing when its newest finished run failed: the server rule (`FAILING_JOBS_SQL` in pages.py) behind the sidebar, tab, and Home counts.
 */
const failures = (data: Timeline) => {
  // the server adds each failing job's newest failed run to the newest 20 runs, so this sees every failing job
  const newest = new Map<string, string>();
  for (const job of data.jobs) if (["succeeded", "failed"].includes(job.status) && !newest.has(job.name)) newest.set(job.name, job.status);
  const failedJobs = data.jobs.filter((job) => job.status === "failed" && newest.get(job.name) === "failed");
  // job failures already show as job rows; the latest other error is the one to read first
  const latest = data.events.find((event) => event.state === "error" && event.kind !== "job");
  const failing = [...newest.values()].filter((status) => status === "failed").length;
  return { failing, failedJobs, unretried: failedJobs.filter((job) => !job.retried_by), latest };
};
/** The page chat note for one failed run, from its fields only: the error goes in as the server gave it. */
const fixNote = (job: Job) => `${job.name} failed on revision ${job.pinned_revision}${job.error ? `: ${job.error}` : ""}\ntrace ${job.trace_id}`;
const span = (seconds: number) => seconds < 120 ? `${seconds} s` : seconds < 7200 ? `${Math.round(seconds / 60)} min` : `${Math.round(seconds / 3600)} h`;
const every = (schedule: Schedule) => schedule.cron ?? (schedule.interval_seconds ? `every ${span(schedule.interval_seconds)}` : "");

/** Reads `/events` for one page, again every 5 s while the document is shown. A failed re-read keeps the last good data. */
function useTimeline(pageId: string) {
  const [read, setRead] = useState<Read>(() => unread(pageId));
  const [tick, setTick] = useState(0);
  const refresh = useCallback(() => setTick((count) => count + 1), []);
  useEffect(() => {
    const timer = setInterval(() => { if (!document.hidden) refresh(); }, POLL_MS);
    return () => clearInterval(timer);
  }, [refresh]);
  useEffect(() => {
    const controller = new AbortController();
    const settle = (next: (last: Read) => Read) => {
      if (!controller.signal.aborted) setRead((last) => next(last.id === pageId ? last : unread(pageId)));
    };
    void shellFetch(healthApi(pageId, "/events"), { cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        if (response.status === 404) return settle(() => ({ ...unread(pageId), missing: true }));
        if (!response.ok) throw new Error(String(response.status));
        const body = await response.json() as Partial<Timeline>;
        const data = { events: body.events ?? [], jobs: body.jobs ?? [], schedules: body.schedules ?? [], webhooks: body.webhooks ?? [] };
        settle(() => ({ id: pageId, data, at: Date.now(), failed: false, missing: false }));
      })
      .catch(() => settle((last) => ({ ...last, failed: true })));
    return () => controller.abort();
  }, [pageId, tick]);
  return { ...(read.id === pageId ? read : unread(pageId)), refresh };
}

/** `children`: more actions for the failed run, in the same row */
function JobRetry({ pageId, job, done, children }: { pageId: string; job: Job; done: () => void; children?: ReactNode }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [queued, setQueued] = useState<{ id: string; status: string } | null>(null);
  const retry = job.retried_by ?? queued;
  async function run() {
    setBusy(true);
    setError(false);
    try {
      const response = await shellFetch(healthApi(pageId, `/jobs/${encodeURIComponent(job.id)}/retry`), { method: "POST" });
      // 409: the job is no longer failed; the reread shows its current state
      if (!response.ok && response.status !== 409) throw new Error(String(response.status));
      if (response.ok) {
        const receipt = await response.json() as { id: string; status: string };
        setQueued({ id: receipt.id, status: receipt.status });
      }
      done();
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }
  if (retry) return <>
    <p role="status">Retried with the same input as job <code>{retry.id}</code> · {retry.status}</p>
    {children && <div className="health-actions">{children}</div>}
  </>;
  return <div className="health-actions">
    <Button className="btn" disabled={busy} onClick={() => void run()}>{busy ? "Retrying…" : "Retry with same input"}</Button>
    {children}
    {error && <p role="alert">Could not retry this job. Try again.</p>}
  </div>;
}

/** `ask`: puts a note about a failed run into the page chat's draft (only while that draft is writable). */
function JobItem({ pageId, job, open, done, ask }: { pageId: string; job: Job; open?: boolean; done: () => void; ask?: (note: string) => void }) {
  const failed = job.status === "failed";
  // open only on mount: a reread must not close what the reader opened
  const [initial] = useState(open);
  return <li><details open={initial}>
    <summary>
      <span className="health-name">{job.name}</span>
      <span className="health-state" data-failed={failed || undefined}>{failed && <span aria-hidden="true">× </span>}{job.status}</span>
      <span className="health-meta"><When at={job.created_at * 1000} />{finished(job) && ` · ${duration(job)}`}{job.max_attempts > 1 && ` · attempt ${job.attempt}/${job.max_attempts}`}</span>
    </summary>
    <div className="health-detail">
      <dl>
        <dt>Queued</dt><dd><When at={job.created_at * 1000} full /></dd>
        {finished(job) && <><dt>Duration</dt><dd>{duration(job)}</dd></>}
        <dt>Trace</dt><dd><code>{job.trace_id}</code></dd>
        <dt>Job</dt><dd><code>{job.id}</code></dd>
      </dl>
      {job.error && <p className="health-error">{job.error}</p>}
      {job.message && <pre>{job.message}</pre>}
      {failed && <JobRetry pageId={pageId} job={job} done={done}>
        {ask && <Button className="btn" onClick={() => ask(fixNote(job))}>Ask page chat to fix this</Button>}
      </JobRetry>}
      {job.logs && <><h4>Logs</h4><pre tabIndex={0}>{job.logs}</pre></>}
      {job.output_preview !== null && <><h4>Output</h4><pre tabIndex={0}>{job.output_preview}</pre></>}
    </div>
  </details></li>;
}

function EventItem({ event, open }: { event: PageEvent; open?: boolean }) {
  const failed = event.state === "error";
  const [initial] = useState(open);
  return <li><details open={initial}>
    <summary>
      <span className="health-name">{event.summary}</span>
      {/* the summary already names what happened ("Build succeeded"); only an error gets a tag */}
      {failed && <span className="health-state" data-failed><span aria-hidden="true">× </span>error</span>}
      <span className="health-meta"><When at={event.created_at} />{event.revision !== null && ` · revision ${event.revision}`}</span>
    </summary>
    <div className="health-detail">
      <dl>
        <dt>Time</dt><dd><When at={event.created_at} full /></dd>
        <dt>Kind</dt><dd>{event.kind}</dd>
      </dl>
      {event.detail && <><pre tabIndex={0}>{event.detail}</pre><div className="health-actions"><CopyButton value={event.detail} label="Copy detail" /></div></>}
    </div>
  </details></li>;
}

/** A page's runtime health: failures first, then recent activity, then schedules, webhooks, and secrets when the page declares them. */
export function PageHealth({ pageId, ask }: { pageId: string; ask?: (note: string) => void }) {
  const health = useTimeline(pageId);
  const { data, refresh } = health;
  if (health.missing) return <section className="health"><p role="alert">This page does not exist.</p></section>;
  if (!data) {
    return <section className="health" aria-busy={!health.failed}>
      {health.failed
        ? <p role="alert">Could not load page health. <Button className="tree-action" onClick={refresh}>Retry</Button></p>
        : <p role="status" className="health-quiet">Reading page health…</p>}
    </section>;
  }
  const { failing, failedJobs, unretried, latest } = failures(data);
  const activity = [
    // a failed run of a job that has since succeeded is history, not a failure
    ...data.jobs.filter((job) => !failedJobs.includes(job))
      .map((job) => ({ at: job.created_at * 1000, node: <JobItem key={`j${job.id}`} pageId={pageId} job={job} done={refresh} /> })),
    ...data.events.filter((event) => event !== latest && event.kind !== "job" && !routine(event))
      .map((event) => ({ at: Date.parse(event.created_at), node: <EventItem key={`e${event.id}`} event={event} /> })),
  ].sort((a, b) => b.at - a.at).slice(0, 20);

  return <section className="health" aria-labelledby="health-heading">
    <header className="health-head">
      <h2 id="health-heading">Health</h2>
      <span className="health-summary" data-failed={failing > 0 || undefined}>
        {failing ? `${failing} failing ${failing === 1 ? "job" : "jobs"}${failedJobs.length > failing ? ` · ${failedJobs.length} failed runs` : ""}`
          : latest ? "Last error below" : "No failures"}
      </span>
    </header>
    {health.failed && health.at !== null && <p className="health-stale" role="alert">
      Could not refresh. Showing data from <When at={health.at} full />. <Button className="tree-action" onClick={refresh}>Retry</Button>
    </p>}
    {(failedJobs.length > 0 || latest) && <section aria-labelledby="health-failures">
      <h3 id="health-failures">Failures</h3>
      <ul className="health-list">
        {failedJobs.map((job) => <JobItem key={job.id} pageId={pageId} job={job} open={job.id === unretried[0]?.id} done={refresh} ask={ask} />)}
        {latest && <EventItem event={latest} open={!failedJobs.length} />}
      </ul>
    </section>}
    <section aria-labelledby="health-activity">
      <h3 id="health-activity">Recent activity</h3>
      {activity.length ? <ul className="health-list">{activity.map((item) => item.node)}</ul>
        : <p className="health-quiet">No activity yet. Builds, jobs, and errors appear here.</p>}
    </section>
    {data.schedules.length > 0 && <section aria-labelledby="health-schedules">
      <h3 id="health-schedules">Schedules</h3>
      <ul className="health-list">{data.schedules.map((schedule) => <li key={schedule.name} className="health-row">
        <div className="health-line">
          <span className="health-name">{schedule.name}</span>
          <span className="health-state">{schedule.enabled ? "on" : "off"}</span>
        </div>
        <p className="health-meta">
          runs {schedule.job}{every(schedule) && ` ${every(schedule)}`} · last {schedule.last_run_at ? <When at={schedule.last_run_at} /> : "never"}
          {schedule.enabled && <> · next {!schedule.next_run_at ? "—" : Date.parse(schedule.next_run_at) <= Date.now() ? "due now" : <When at={schedule.next_run_at} />}</>}
        </p>
        {schedule.error && <p className="health-error"><span aria-hidden="true">× </span>Could not queue: {schedule.error}</p>}
      </li>)}</ul>
    </section>}
    {data.webhooks.length > 0 && <section aria-labelledby="health-webhooks">
      <h3 id="health-webhooks">Webhooks</h3>
      <ul className="health-list">{data.webhooks.map((hook) => <WebhookRow key={`${pageId}:${hook.name}`} pageId={pageId} hook={hook} onChanged={refresh} />)}</ul>
    </section>}
    <PageSecrets key={pageId} pageId={pageId} />
  </section>;
}
