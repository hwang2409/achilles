import { useState, type RefObject } from "react";
import { Button } from "../../layout/Button";

export const healthApi = (pageId: string, path: string) => `/api/pages/${encodeURIComponent(pageId)}${path}`;

const clock = new Intl.DateTimeFormat(undefined, { timeStyle: "short" });
const dayClock = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const fullClock = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "medium" });

/** The one date format on Health: the time today, the day and time before; `full` adds seconds and the year. */
export function When({ at, full }: { at: string | number; full?: boolean }) {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return <>—</>;
  const format = full ? fullClock : date.toDateString() === new Date().toDateString() ? clock : dayClock;
  return <time dateTime={date.toISOString()} title={fullClock.format(date)}>{format.format(date)}</time>;
}

export function CopyButton({ value, label }: { value: string; label: string }) {
  const [status, setStatus] = useState("");
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setStatus("Copied");
    } catch {
      setStatus("Could not copy");
    }
  }
  return <><Button className="tree-action" onClick={() => void copy()}>{label}</Button><span role="status" className="health-quiet">{status}</span></>;
}

/** An inline confirm for a change that breaks something: the action takes focus; Cancel or Escape returns focus to the opener without a write. */
export function Confirm({ id, question, action, busy, opener, onConfirm, onCancel }: {
  id: string; question: string; action: string; busy: boolean; opener: RefObject<HTMLButtonElement | null>; onConfirm: () => void; onCancel: () => void;
}) {
  const cancel = () => { onCancel(); opener.current?.focus(); };
  return <div className="health-confirm" role="group" aria-labelledby={id} onKeyDown={(event) => {
    if (event.key !== "Escape") return;
    event.stopPropagation();
    cancel();
  }}>
    <p id={id}>{question}</p>
    <div className="health-actions">
      <Button className="btn primary" autoFocus disabled={busy} onClick={onConfirm}>{action}</Button>
      <Button className="btn" disabled={busy} onClick={cancel}>Cancel</Button>
    </div>
  </div>;
}
