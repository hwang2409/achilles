import { useEffect, useState } from "react";
import { shellHeaders } from "../shell";
import { Button } from "../surface/Button";
import { ModuleFrame, ModuleState } from "../surface/ModuleState";
import { pagesRoute, surfaceHref } from "../surface/routes";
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
type Job = { id: string; name: string; status: string; attempt: number; max_attempts: number; trace_id: string; error: string | null; message: string | null; logs: string; output_preview: string | null; retried_by: { id: string; status: string } | null };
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
const formatTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "medium" });
const time = (stamp: string) => <time dateTime={stamp} title={stamp}>{formatTime.format(new Date(stamp))}</time>;

function WebhookRow({ pageId, hook }: { pageId: string; hook: Webhook }) {
  const [current, setCurrent] = useState<Webhook>(hook);
  const [bearer, setBearer] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  async function configure(action: "rotate" | "revoke") {
    setBearer(undefined);
    setBusy(true);
    setError(false);
    try {
      const response = await fetch(`/api/pages/${encodeURIComponent(pageId)}/webhooks/${encodeURIComponent(hook.name)}/${action}`, {
        method: "POST", headers: shellHeaders(),
      });
      if (!response.ok) throw new Error();
      const { bearer: issued, ...updated } = await response.json() as Webhook & { bearer?: string };
      setCurrent(updated);
      setBearer(issued);
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }
  return <li className="health-schedule">
    <strong>{current.name}</strong> · {current.job} · {current.enabled ? "enabled" : "disabled"}
    <br /><code>{current.path}</code>
    <br />Last receipt: {current.last_received_at ? time(current.last_received_at) : "—"}
    <div>
      <Button disabled={busy} onClick={() => void configure("rotate")}>{current.enabled ? "rotate bearer" : "issue bearer"}</Button>{" "}
      {current.enabled && <Button disabled={busy} onClick={() => void configure("revoke")}>revoke</Button>}
    </div>
    {error && <p role="alert">could not update webhook. try again.</p>}
    {bearer && <div>
      <p role="status">copy this bearer now. achilles will not show it again.</p>
      <code>{bearer}</code>{" "}<Button onClick={() => setBearer(undefined)}>hide</Button>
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
  useEffect(() => {
    const controller = new AbortController();
    const query = revision ? `?revision=${encodeURIComponent(revision)}` : "";
    void fetch(`/api/pages/${encodeURIComponent(pageId)}/events${query}`, { headers: shellHeaders(), signal: controller.signal })
      .then(async (response) => response.ok ? await response.json() as Timeline : response.status === 404 ? "missing" : "failed")
      .then((result) => { if (!controller.signal.aborted) setData(result); }, () => { if (!controller.signal.aborted) setData("failed"); });
    return () => controller.abort();
  }, [pageId, revision, attempt]);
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
          {" · Next: "}{schedule.next_run_at ? time(schedule.next_run_at) : "—"}
          {schedule.error && <div>Failed to enqueue: {schedule.error}</div>}
        </li>)}
      </ul>
    </section>}
    {!!timeline.webhooks?.length && <section aria-label="Webhooks">
      <h2>Webhooks</h2>
      <ul className="health-events">
        {timeline.webhooks.map((hook) => <WebhookRow key={`${pageId}:${hook.path}`} pageId={pageId} hook={hook} />)}
      </ul>
    </section>}
    {!!timeline.jobs?.length && <section aria-label="Recent jobs">
      <h2>Recent jobs</h2>
      <ol className="health-events">
        {timeline.jobs.map((job) => <li key={job.id}><details>
          <summary>{job.name} · {job.status} · {job.attempt}/{job.max_attempts} attempts</summary>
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

const eventClock = new Intl.DateTimeFormat(undefined, { timeStyle: "short" });
const eventDate = new Intl.DateTimeFormat(undefined, { dateStyle: "short" });
const stateMark = { ok: "✓", error: "×", info: "·" };

function EventDetail({ detail }: { detail: string }) {
  const [copyStatus, setCopyStatus] = useState("");
  async function copy() {
    try {
      await navigator.clipboard.writeText(detail);
      setCopyStatus("Copied");
    } catch {
      setCopyStatus("Could not copy");
    }
  }
  return <>
    <pre tabIndex={0} role="region" aria-label="Event detail">{detail}</pre>
    <div className="health-links">
      <Button variant="ghost" onClick={copy}>Copy detail</Button>
      <span role="status">{copyStatus}</span>
    </div>
  </>;
}

function EventTimeline({ pageId, events }: { pageId: string; events: PageEvent[] }) {
  if (!events.length) return <ModuleState kind="empty" title="no events yet" detail="Builds, frame errors, and render checks will appear here." />;
  const today = new Date().toDateString();
  return <ol className="health-events" aria-label="Page events, newest first">
    {events.map((item) => {
      const date = new Date(item.created_at);
      return <li key={item.id}>
        <details>
          <summary><span className="health-row">
            <time dateTime={item.created_at} title={item.created_at}>{(date.toDateString() === today ? eventClock : eventDate).format(date)}</time>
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
      </li>;
    })}
  </ol>;
}
