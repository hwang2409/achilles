import { useEffect, useState } from "react";
import { shellHeaders } from "../shell";
import { ModuleFrame, ModuleState } from "../surface/ModuleState";
import { pagesRoute, surfaceHref } from "../surface/routes";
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
type Timeline = {
  title: string;
  route: string;
  events: PageEvent[];
  revision: { version: number; created_at: string; digest: string | null; artifact_size: number | null; failed: number } | null;
};

export const pageHealthHref = (id: string, result = "") => surfaceHref(`${pagesRoute.path}/health/${encodeURIComponent(id)}${result}`);
const formatTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "medium" });
const time = (stamp: string) => <time dateTime={stamp} title={stamp}>{formatTime.format(new Date(stamp))}</time>;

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
  const event = timeline?.events.find((item) => item.kind === "render" && String(item.id) === render);
  const code = timeline?.revision;
  return <ModuleFrame title={revision ? `Revision ${revision}` : render ? "Render result" : "Page health"} subtitle={timeline?.title}
    actions={<a className="health-link" href={revision || render ? href : timeline ? surfaceHref(timeline.route) : surfaceHref(pagesRoute.path)}>{revision || render ? "Back to health" : timeline ? "Back to page" : "Back to Pages"}</a>}>
    <div className="page-health">
      {data === "failed" ? <ModuleState kind="failed" title="could not load page health" action={{ label: "retry", run: () => { setData(null); setAttempt(attempt + 1); } }} />
        : data === "missing" ? <ModuleState kind="failed" title="page not found" />
        : !timeline ? <ModuleState kind="loading" title="reading page health…" />
        : revision ? code ? <dl className="health-revision">
          <dt>Saved</dt><dd>{time(code.created_at)}</dd>
          <dt>Build</dt><dd>{code.failed ? "Failed" : "Succeeded"}</dd>
          {code.digest && <><dt>Bundle digest</dt><dd><code>{code.digest}</code></dd><dt>Bundle size</dt><dd>{code.artifact_size?.toLocaleString()} bytes</dd></>}
        </dl> : <ModuleState kind="empty" title="revision not found" />
        : render ? event ? <section className="health-result">
          <h2>{event.summary}</h2>
          <p>{time(event.created_at)} · {event.state}</p>
          <pre>{event.detail}</pre>
          {event.revision !== null && <a className="health-link" href={pageHealthHref(pageId, `/revision/${event.revision}`)}>Revision {event.revision}</a>}
        </section> : <ModuleState kind="empty" title="render result is no longer in the timeline" />
        : timeline.events.length ? <ol className="health-events" aria-label="Page events, newest first">
          {timeline.events.map((item) => <li key={item.id}>
            <details>
              <summary><span className="health-row">{time(item.created_at)}<span>{item.kind}</span><span className="health-state" data-state={item.state}>{item.state}</span><span>{item.summary}</span></span></summary>
              <div className="health-detail">
                {item.detail && <pre>{item.detail}</pre>}
                <div className="health-links">
                  {item.revision !== null && <a className="health-link" href={pageHealthHref(pageId, `/revision/${item.revision}`)}>Revision {item.revision}</a>}
                  {item.kind === "render" && <a className="health-link" href={pageHealthHref(pageId, `/render/${item.id}`)}>Render result</a>}
                </div>
              </div>
            </details>
          </li>)}
        </ol> : <ModuleState kind="empty" title="no events yet" detail="Builds, frame errors, and render checks will appear here." />}
    </div>
  </ModuleFrame>;
}
