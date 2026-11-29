import { useState, type KeyboardEvent, type ReactNode } from "react";
import { formatBytes, formatCount, formatDay, formatHour, formatPercent, formatTokens } from "./format";
import { errorShare } from "./errorShare";
import type { ModelSeriesPoint, SeriesPoint, TelemetryOverview } from "./telemetry-types";
import { Segmented, type SegmentedOption } from "../surface/Tabs";

type Chart = "calls" | "tokens";
export const CHARTS: SegmentedOption<Chart>[] = [{ value: "calls", label: "Calls" }, { value: "tokens", label: "Tokens" }];

/** Whether new data is being saved, in one word set shared by the page header and the overview. "ready" alone says
 * only that the receiver can take data: it is "saving" only after an export landed, so a switch that is off never sits
 * next to a green "saving" (the on/off itself comes only from the switch). */
export function receiverState(status: Pick<TelemetryOverview["status"], "receiver" | "last_export">) {
  if (status.receiver !== "ready") return RECEIVER[status.receiver];
  return status.last_export === "ok" ? { text: "Saving new data", tone: "ok", mark: "■" }
    : status.last_export === "error" ? { text: "Not saving new data", tone: "danger", mark: "▲" }
    : { text: "No new data yet", tone: "muted", mark: "■" };
}
const RECEIVER = {
  starting: { text: "Starting", tone: "warn", mark: "□" },
  stopped: { text: "Stopped", tone: "muted", mark: "■" },
  error: { text: "Not working", tone: "danger", mark: "▲" },
} as const;
const ENDPOINT = { builtin: "on this computer", external: "sent to your own collector" } as const;

export function Overview({ overview, bucket, chart, setChart, empty }: { overview: TelemetryOverview; bucket: "hour" | "day"; chart: Chart; setChart: (chart: Chart) => void; empty: ReactNode }) {
  const { status, totals, series } = overview;
  const receiver = receiverState(status);
  const rate = formatPercent(errorShare({ spans: totals }), 1);
  return (
    <div className="tm-overview">
      <h1 className="tm-visually-hidden">Telemetry overview</h1>
      <ul className="tm-strip" aria-label="Collection and storage">
        <li>
          <span aria-hidden="true" className={`tm-mark tm-${receiver.tone}`}>{receiver.mark} </span><b>{receiver.text}</b>
          {status.endpoint && <span className="tm-dim"> {ENDPOINT[status.endpoint]}</span>}
        </li>
        {(status.oldest_raw_ns !== null || status.oldest_rollup_ns !== null) && <li className="tm-dim">
          {status.oldest_raw_ns !== null && <>Every step since <b>{formatDay(status.oldest_raw_ns)}</b></>}
          {status.oldest_raw_ns !== null && status.oldest_rollup_ns !== null && " · "}
          {status.oldest_rollup_ns !== null && <>Hourly totals since <b>{formatDay(status.oldest_rollup_ns)}</b></>}
        </li>}
        <li className="tm-dim">
          Space used <span className="tm-meter" aria-hidden="true"><span style={{ width: `${Math.min(100, (status.used_bytes / Math.max(1, status.max_bytes)) * 100)}%` }} /></span>
          <b>{formatBytes(status.used_bytes)}</b> of {formatBytes(status.max_bytes)}
        </li>
      </ul>
      {totals.spans === 0 ? empty : <>
        <div className="tm-metrics">
          <Metric label="Chats and agents" value={formatCount(totals.sessions)} className="tm-m-sessions" />
          <Metric label="Model calls" mark="■" markClass="tm-accent" value={formatCount(totals.model_calls)} className="tm-m-calls" />
          <Metric label="Tool calls" mark="■" markClass="tm-tool" value={formatCount(totals.tool_calls)} className="tm-m-tools" />
          <Metric label="Failed steps" mark="▲" markClass="tm-error" tone="danger" value={formatCount(totals.errors)} detail={rate} detailSuffix=" of all steps" className="tm-m-errors" />
          <Metric label="Tokens" value={formatTokens(totals.total_tokens)} detail={`in ${formatTokens(totals.input_tokens)} · out ${formatTokens(totals.output_tokens)}`} className="tm-m-tokens" />
          <Segmented className="tm-toggle" label="Chart shows" value={chart} options={CHARTS} onChange={setChart} />
        </div>
        <TrendChart series={series} chart={chart} bucket={bucket} />
      </>}
    </div>
  );
}

function Metric({ label, value, detail, detailSuffix, mark, markClass, tone, className }: { label: string; value: string; detail?: string | null; detailSuffix?: string; mark?: string; markClass?: string; tone?: "danger"; className?: string }) {
  return (
    <div className={`tm-metric${className ? ` ${className}` : ""}`}>
      <span className="tm-metric-label">{mark && <span aria-hidden="true" className={`tm-metric-mark ${markClass}`}>{mark} </span>}{label}</span>
      <span className="tm-metric-value-line">
        <span className={`tm-metric-value${tone ? ` tm-${tone}` : ""}`}>{value}</span>
        {detail && <span className="tm-metric-detail">{detail}{detailSuffix && <span className="tm-metric-suffix">{detailSuffix}</span>}</span>}
      </span>
    </div>
  );
}

/** Blocks at the real size of the metrics and chart, so nothing jumps when the first read lands. */
export function OverviewSkeleton() {
  return (
    <div className="tm-skeleton" aria-hidden="true">
      <div className="tm-skeleton-metrics">{[0, 1, 2].map((index) => <div key={index}><i /><b /></div>)}</div>
      <div className="tm-skeleton-chart">{[8, 6, 4, 14, 28, 42, 50, 58, 70, 62, 48, 38].map((height, index) => <i key={index} style={{ height: `${height}%` }} />)}</div>
    </div>
  );
}

type ChartPoint = SeriesPoint | ModelSeriesPoint;

const bucketLabel = (point: ChartPoint, bucket: "hour" | "day") =>
  bucket === "hour" ? `${formatHour(point.start_ns)} – ${formatHour(point.end_ns)}` : formatDay(point.start_ns);

/**
 * Bars per bucket: model calls or total tokens. Only model-grouped buckets can show a call error share. The bucket that holds now is dashed: it is
 * still filling. One tab stop; arrow keys and the pointer pick a bucket, and its exact numbers show in a live tooltip.
 */
export function TrendChart({ series, chart, bucket }: { series: ChartPoint[]; chart: Chart; bucket: "hour" | "day" }) {
  const [active, setActive] = useState<number | null>(null);
  const value = (point: ChartPoint) => (chart === "calls" ? point.model_calls : point.total_tokens);
  const max = Math.max(1, ...series.map(value));
  const step = Math.max(1, Math.ceil(series.length / 8));
  const middle = Math.floor(series.length / 2); // narrow screens keep only the first, the middle, and "now"
  const shown = active !== null && active < series.length ? series[active] : null;
  const nowNs = Date.now() * 1e6;
  const keys = (event: KeyboardEvent) => {
    const last = series.length - 1;
    const move = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
    if (event.key === "Home") setActive(0);
    else if (event.key === "End") setActive(last);
    else if (move) setActive(Math.min(last, Math.max(0, (active ?? (move > 0 ? -1 : last + 1)) + move)));
    else if (event.key === "Escape") setActive(null);
    else return;
    event.preventDefault();
  };
  const modelSeries = series[0] && "errored_model_calls" in series[0];
  const what = chart === "calls" ? `Model calls per ${bucket}${modelSeries ? " · failed calls on top" : ""}` : `Tokens per ${bucket}`;
  return (
    <figure className="tm-chart">
      <figcaption className="tm-chart-head">
        <span>{what}</span>
        <span className="tm-chart-now">now {formatHour(nowNs)} · dashed = this {bucket} so far</span>
      </figcaption>
      <div className="tm-chart-body">
        <div
          className="tm-plot"
          tabIndex={0}
          role="group"
          aria-label={`${what}. use the left and right arrow keys to read each ${bucket}.`}
          onKeyDown={keys}
          onMouseLeave={() => setActive(null)}
          onBlur={() => setActive(null)}
        >
          {series.map((point, index) => {
            const share = chart === "calls" && "errored_model_calls" in point ? errorShare({ modelBucket: point }) : null;
            const open = point.start_ns <= nowNs && nowNs < point.end_ns;
            return (
              <div key={point.start_ns} className={`tm-col${index === active ? " tm-col-active" : ""}${open ? " tm-col-open" : ""}`} onMouseEnter={() => setActive(index)}>
                <div className="tm-bar-fill" style={{ height: `${(value(point) / max) * 100}%` }}>
                  {share !== null && share > 0 && <div className="tm-bar-error" style={{ height: `${share * 100}%` }} />}
                </div>
                {(index % step === 0 || index === middle) && <span className={`tm-tick${index === 0 || index === middle ? " tm-tick-key" : ""}`} aria-hidden="true">{bucket === "hour" ? formatHour(point.start_ns) : formatDay(point.start_ns)}</span>}
              </div>
            );
          })}
          <span className="tm-tick tm-tick-now" aria-hidden="true">now</span>
        </div>
        {/* the live region stays mounted: screen readers skip a region that appears in the same change as its text */}
        <div aria-live="polite">
          {shown && <div className="tm-tooltip" style={{ left: `${((active! + 0.5) / series.length) * 100}%` }} data-side={active! > series.length / 2 ? "left" : "right"}>
            <b>{bucketLabel(shown, bucket)}</b>
            <dl>
              <dt>model calls</dt><dd>{formatCount(shown.model_calls)}</dd>
              {"errored_model_calls" in shown
                ? <><dt>errored model calls</dt><dd className="tm-error">{formatCount(shown.errored_model_calls)}</dd></>
                : <><dt>errored spans</dt><dd className="tm-error">{formatCount(shown.errors)}</dd></>}
              <dt>tool calls</dt><dd>{formatCount(shown.tool_calls)}</dd>
              <dt>tokens</dt><dd>{formatTokens(shown.total_tokens)}</dd>
            </dl>
          </div>}
        </div>
      </div>
    </figure>
  );
}
