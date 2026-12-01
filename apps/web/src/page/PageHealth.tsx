import { useEffect, useState } from "react";
import { shellHeaders } from "../shell";
import { Button } from "../surface/Button";
import { ModuleFrame, ModuleState } from "../surface/ModuleState";
import { pagesRoute, surfaceHref } from "../surface/routes";
import { CopyButton, failingText, When } from "./healthBits";
import { PageSecrets } from "./PageSecrets";
import "./page-health.css";

type PageEvent = {
  id: number;
  revision: number | null;
  created_at: string;
  kind: string;
  state: "ok" | "error" | "info";
  summary: string;
  detail: string;
};
type Job = { id: string; name: string; status: string; attempt: number; max_attempts: number; trace_id: string; error: string | null; message: string | null; logs: string; output_preview: string | null; created_at: number; updated_at: number; retried_by: { id: string; status: string } | null };
type Schedule = { name: string; job: string; enabled: boolean; last_run_at: string | null; next_run_at: string | null; error: string | null };
type Webhook = { name: string; job: string; path: string; enabled: boolean; last_received_at: string | null };
type Timeline = {
  schedules: Schedule[];
  webhooks: Webhook[];
  jobs: Job[];
  title: string;
  route: string;
  events: PageEvent[];
  revision: { version: number; created_at: string; digest: string | null; artifact_size: number | null; failed: number } | null;
};

export const pageHealthHref = (id: string, result = "") => surfaceHref(`${pagesRoute.path}/health/${encodeURIComponent(id)}${result}`);
const time = (stamp: string) => <When at={stamp} />;
// shortcut: duration runs from enqueue to the last update (the job table has no start time); add started_at if queue waits grow.
const duration = (job: Job) => {
  const seconds = job.updated_at - job.created_at;
  return seconds < 60 ? `${seconds.toFixed(1)} s` : `${Math.round(seconds / 60)} min`;
};
// the asks before a webhook change that breaks live senders
const webhookAsk = {
  rotate: "rotate the bearer? senders using the old bearer stop working.",
  revoke: "revoke this webhook? senders stop working until you issue a new bearer.",
};

function WebhookRow({ pageId, hook: current, onChanged }: { pageId: string; hook: Webhook; onChanged: () => void }) {
  const [bearer, setBearer] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [pending, setPending] = useState<"rotate" | "revoke" | null>(null);
  const url = new URL(current.path, location.origin).href;
  async function configure(action: "rotate" | "revoke") {
    setPending(null);
    setBearer(undefined);
    setBusy(true);
    setError(false);
    try {
      const response = await fetch(`/api/pages/${encodeURIComponent(pageId)}/webhooks/${encodeURIComponent(current.name)}/${action}`, {
        method: "POST", headers: shellHeaders(),
      });
      if (!response.ok) throw new Error();
      setBearer((await response.json() as { bearer?: string }).bearer);
      onChanged();
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }
  return <li className="health-schedule">
    <strong>{current.name}</strong> · {current.job} · {current.enabled ? "enabled" : "disabled"}
    <br /><code>{url}</code>
    <br />Last receipt: {current.last_received_at ? time(current.last_received_at) : "—"}
    {pending ? <div className="health-links">
      <span id={`${current.name}-ask`}>{webhookAsk[pending]}</span>
      <Button autoFocus aria-describedby={`${current.name}-ask`} onClick={() => void configure(pending)}>confirm</Button>
      <Button onClick={() => setPending(null)}>cancel</Button>
    </div> : <div className="health-links">
      {/* a disabled webhook has no senders, so issuing a bearer asks nothing */}
      <Button disabled={busy} onClick={() => current.enabled ? setPending("rotate") : void configure("rotate")}>{current.enabled ? "rotate bearer" : "issue bearer"}</Button>
      {current.enabled && <Button disabled={busy} onClick={() => setPending("revoke")}>revoke</Button>}
    </div>}
    {error && <p role="alert">could not update webhook. try again.</p>}
    {bearer && <div className="health-reveal">
      <p role="status">copy this bearer now. achilles will not show it again.</p>
      <div className="health-links"><code>{url}</code><CopyButton value={url} label="Copy URL" /></div>
      <div className="health-links"><code>{bearer}</code><CopyButton value={bearer} label="Copy bearer" /></div>
      <Button onClick={() => setBearer(undefined)}>hide</Button>
    </div>}
  </li>;
}

function JobRetry({ pageId, jobId, done }: { pageId: string; jobId: string; done: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  async function retry() {
    setBusy(true);
    setError(false);
    try {
      const response = await fetch(`/api/pages/${encodeURIComponent(pageId)}/jobs/${encodeURIComponent(jobId)}/retry`, { method: "POST", headers: shellHeaders() });
      if (!response.ok) throw new Error();
      done();
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }
  return <div>
    <Button disabled={busy} onClick={() => void retry()}>retry with same input</Button>
    {error && <p role="alert">could not retry this job. try again.</p>}
  </div>;
}

export function PageHealth({ pageId, revision, render }: { pageId: string; revision?: string; render?: string }) {
  const href = pageHealthHref(pageId);
  const [attempt, setAttempt] = useState(0);
  const [data, setData] = useState<Timeline | "failed" | "missing" | null>(null);
  const [tick, setTick] = useState(0);
  const refresh = () => setTick((count) => count + 1);
  // live: read again every 5 s while the tab shows the overview; a failed re-read keeps what is on screen
  useEffect(() => {
    if (revision || render) return;
    const timer = setInterval(() => { if (!document.hidden) refresh(); }, 5000);
    return () => clearInterval(timer);
  }, [revision, render]);
  useEffect(() => {
    const controller = new AbortController();
    const query = revision ? `?revision=${encodeURIComponent(revision)}` : "";
    const show = (result: Timeline | "failed" | "missing") => {
      if (!controller.signal.aborted) setData((shown) => result === "failed" && shown && typeof shown !== "string" ? shown : result);
    };
    void fetch(`/api/pages/${encodeURIComponent(pageId)}/events${query}`, { headers: shellHeaders(), signal: controller.signal })
      .then(async (response) => response.ok ? await response.json() as Timeline : response.status === 404 ? "missing" : "failed")
      .then(show, () => show("failed"));
    return () => controller.abort();
  }, [pageId, revision, attempt, tick]);
  const timeline = data && typeof data !== "string" ? data : null;
  let content;
  if (data === "failed") content = <ModuleState kind="failed" title="could not load page health" action={{ label: "retry", run: () => { setData(null); setAttempt(attempt + 1); } }} />;
  else if (data === "missing") content = <ModuleState kind="failed" title="page not found" />;
  else if (!timeline) content = <ModuleState kind="loading" title="reading page health…" />;
  else if (revision) content = <RevisionDetails code={timeline.revision} />;
  else if (render) content = <RenderResult pageId={pageId} event={timeline.events.find((item) => item.kind === "render" && String(item.id) === render)} />;
  else content = <>
    <PageSecrets key={pageId} pageId={pageId} />
    {!!timeline.schedules?.length && <section aria-label="Schedules">
      <h2>Schedules</h2>
      <ul className="health-events">
        {timeline.schedules.map((schedule) => <li className="health-schedule" key={schedule.name}>
          <strong>{schedule.name}</strong> · {schedule.job}{!schedule.enabled && " · disabled"}
          <br />Last: {schedule.last_run_at ? time(schedule.last_run_at) : "—"}
          {" · Next: "}{!schedule.next_run_at ? "—" : Date.parse(schedule.next_run_at) <= Date.now() ? "due now" : time(schedule.next_run_at)}
          {schedule.error && <div>Failed to enqueue: {schedule.error}</div>}
        </li>)}
      </ul>
    </section>}
    {!!timeline.webhooks?.length && <section aria-label="Webhooks">
      <h2>Webhooks</h2>
      <ul className="health-events">
        {timeline.webhooks.map((hook) => <WebhookRow key={`${pageId}:${hook.name}`} pageId={pageId} hook={hook} onChanged={refresh} />)}
      </ul>
    </section>}
    {!!timeline.jobs?.length && <section aria-label="Recent jobs">
      <h2>Recent jobs</h2>
      <ol className="health-events">
        {timeline.jobs.map((job) => <li key={job.id}><details>
          <summary>{job.name} · <span className="health-state" data-state={job.status === "failed" ? "error" : undefined}>{job.status === "failed" && <span aria-hidden="true">× </span>}{job.status}</span>
            {" · "}<When at={job.created_at * 1000} />
            {["succeeded", "failed", "cancelled"].includes(job.status) && ` · ${duration(job)}`}
            {job.max_attempts > 1 && ` · ${job.attempt}/${job.max_attempts} attempts`}</summary>
          <div className="health-detail">
            <p>Job {job.id}<br />Trace {job.trace_id}</p>
            {job.error && <p>{job.error}</p>}
            {job.message && <pre>{job.message}</pre>}
            {job.status === "failed" && (job.retried_by
              ? <p>Retried as job {job.retried_by.id} · {job.retried_by.status}</p>
              : <JobRetry pageId={pageId} jobId={job.id} done={() => setAttempt(attempt + 1)} />)}
            {job.logs && <><p>Logs</p><pre>{job.logs}</pre></>}
            {job.output_preview !== null && <><p>Output preview</p><pre>{job.output_preview}</pre></>}
          </div>
        </details></li>)}
      </ol>
    </section>}
    <EventTimeline pageId={pageId} events={timeline.events} />
  </>;
  return <ModuleFrame title={revision ? `Revision ${revision}` : render ? "Render result" : "Page health"} subtitle={timeline?.title}
    actions={<a className="health-link" href={revision || render ? href : timeline ? surfaceHref(timeline.route) : surfaceHref(pagesRoute.path)}>{revision || render ? "Back to health" : timeline ? "Back to page" : "Back to Pages"}</a>}>
    <div className="page-health">{content}</div>
  </ModuleFrame>;
}

function RevisionDetails({ code }: { code: Timeline["revision"] }) {
  if (!code) return <ModuleState kind="empty" title="revision not found" />;
  return <dl className="health-revision">
    <dt>Saved</dt><dd>{time(code.created_at)}</dd>
    <dt>Build</dt><dd>{code.failed ? "Failed" : "Succeeded"}</dd>
    {code.digest && <><dt>Bundle digest</dt><dd><code>{code.digest}</code></dd><dt>Bundle size</dt><dd>{code.artifact_size?.toLocaleString()} bytes</dd></>}
  </dl>;
}

function RevisionLink({ pageId, revision }: { pageId: string; revision: number | null }) {
  return revision === null ? null : <a className="health-link" href={pageHealthHref(pageId, `/revision/${revision}`)}>Revision {revision}</a>;
}

function RenderResult({ pageId, event }: { pageId: string; event?: PageEvent }) {
  if (!event) return <ModuleState kind="empty" title="render result is no longer in the timeline" />;
  return <section className="health-result">
    <h2>{event.summary}</h2>
    <p>{time(event.created_at)} · {event.state}</p>
    <pre>{event.detail}</pre>
    <RevisionLink pageId={pageId} revision={event.revision} />
  </section>;
}

const stateMark = { ok: "✓", error: "×", info: "·" };
// routine rows repeat what Recent jobs shows once per job: route answers, job state changes, schedule and webhook
// enqueues, runner starts. errors and the rest (builds, renders, credential changes) always show
const routine = (item: PageEvent) => item.state !== "error" &&
  (["handler", "job", "schedule", "runner"].includes(item.kind) || (item.kind === "webhook" && item.state === "ok"));

function EventDetail({ detail }: { detail: string }) {
  return <>
    <pre tabIndex={0} role="region" aria-label="Event detail">{detail}</pre>
    <div className="health-links"><CopyButton value={detail} label="Copy detail" /></div>
  </>;
}

function EventTimeline({ pageId, events }: { pageId: string; events: PageEvent[] }) {
  const [errorsOnly, setErrorsOnly] = useState(false);
  const shown = events.filter((item) => errorsOnly ? item.state === "error" : !routine(item));
  return <section aria-labelledby="health-timeline-heading">
    <div className="health-heading">
      <h2 id="health-timeline-heading">Timeline</h2>
      <label><input type="checkbox" checked={errorsOnly} onChange={(event) => setErrorsOnly(event.currentTarget.checked)} /> errors only</label>
    </div>
    {!shown.length ? <p className="health-empty">{!events.length ? "no events yet. builds, frame errors, and render checks appear here." : errorsOnly ? "no errors in recent events." : "only routine route calls and job runs recently."}</p>
      : <ol className="health-events" aria-label="Page events, newest first">
      {shown.map((item) => <li key={item.id}>
        <details>
          <summary><span className="health-row">
            <When at={item.created_at} />
            <span>{item.kind}</span>
            <span className="health-state" data-state={item.state}><span aria-hidden="true">{stateMark[item.state]} </span>{item.state}</span>
            <span>{item.summary}</span>
          </span></summary>
          <div className="health-detail">
            {item.detail && <EventDetail detail={item.detail} />}
            <div className="health-links">
              <RevisionLink pageId={pageId} revision={item.revision} />
              {item.kind === "render" && <a className="health-link" href={pageHealthHref(pageId, `/render/${item.id}`)}>Render result</a>}
            </div>
          </div>
        </details>
      </li>)}
    </ol>}
  </section>;
}

// the Health entry in the page header and on Pages; it names failing jobs and says nothing when the page is healthy
export function HealthLink({ pageId, failing, label = "Health", name }: { pageId: string; failing?: number; label?: string; name?: string }) {
  return <a className="page-health-link" href={pageHealthHref(pageId)} aria-label={name}>
    {label}{!!failing && <span className="health-failing">{failingText(failing)}</span>}
  </a>;
}

// the page's failing job count, read again every 15 s while the tab is shown; unknown reads as healthy
export function useFailingJobs(pageId: string) {
  const [failing, setFailing] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const read = () => {
      if (document.hidden) return;
      void fetch(`/api/pages/${encodeURIComponent(pageId)}`, { cache: "no-store", signal: controller.signal })
        .then((response) => response.ok ? response.json() as Promise<{ failing_jobs?: number }> : null)
        .then((page) => { if (page && !controller.signal.aborted) setFailing(page.failing_jobs ?? 0); }, () => {});
    };
    read();
    const timer = setInterval(read, 15_000);
    return () => { clearInterval(timer); controller.abort(); };
  }, [pageId]);
  return failing;
}
