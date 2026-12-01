import { useState } from "react";
import { Button } from "../surface/Button";

const clock = new Intl.DateTimeFormat(undefined, { timeStyle: "short" });
const dayClock = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

// the one date format on Health: the time today, the day and time before; the full stamp on hover
export function When({ at }: { at: string | number }) {
  const date = new Date(at);
  return <time dateTime={date.toISOString()} title={date.toLocaleString()}>
    {(date.toDateString() === new Date().toDateString() ? clock : dayClock).format(date)}
  </time>;
}

export const failingText = (count: number) => `${count} failing ${count === 1 ? "job" : "jobs"}`;

export function CopyButton({ value, label = "Copy" }: { value: string; label?: string }) {
  const [status, setStatus] = useState("");
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setStatus("Copied");
    } catch {
      setStatus("Could not copy");
    }
  }
  return <><Button variant="ghost" onClick={copy}>{label}</Button><span role="status">{status}</span></>;
}
