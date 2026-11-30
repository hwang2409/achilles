import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { ZetaClient } from "@fulcrum/zeta";
import { Toggle } from "../settings/BrowserSettings";
import { Button } from "../surface/Button";
import { Confirmation, reviewText, type ReviewText } from "../surface/Confirmation";
import { WRITE_SURFACE } from "../writeSurfaces";
import { supportsFeature } from "../zeta";
import { HOME_SETTINGS_FEATURE, readHomeSettings, STALE, telemetryChange, telemetryLine, type HomeSettings, type Restart, type TelemetryState } from "../settings/homeSettings";

type WithControl = <T>(read: (client: ZetaClient) => Promise<T>) => Promise<{ value: T } | { refused: string }>;
export type TelemetryControl = { withControl: WithControl; live: () => ZetaClient | null };
type Load = { kind: "loading" } | { kind: "failed"; unsafe: boolean } | { kind: "ready"; settings: HomeSettings };
type Change = { enabled: boolean; restart: Restart };
type Attempt = Awaited<ReturnType<ReturnType<typeof telemetryChange>["execute"]>>;

/** The telemetry switch at the top of the Telemetry page. It shows only the saved choice (`home_settings_get`);
 * `recording` (whether zeta records now, null when unknown) changes only the line under it. */
export function TelemetrySwitch({ client, control, recording }: { client: ZetaClient; control: TelemetryControl; recording: boolean | null }) {
  const id = useId();
  const heading = <h2 id={`${id}-label`}>Record telemetry</h2>;
  if (!supportsFeature(client, HOME_SETTINGS_FEATURE)) return <section className="tm-setting" aria-labelledby={`${id}-label`}>
    <div className="tm-setting-row">{heading}<Toggle label="Record telemetry" checked={false} disabled surface={WRITE_SURFACE.settingsTelemetry} onChange={() => {}} /></div>
    <p className="tm-setting-line">This zeta cannot change telemetry here. Update zeta to turn it on or off.</p>
  </section>;
  return <SavedSwitch id={id} heading={heading} client={client} control={control} recording={recording} />;
}

function SavedSwitch({ id, heading, client, control: { withControl, live }, recording }: { id: string; heading: ReactNode; client: ZetaClient; control: TelemetryControl; recording: boolean | null }) {
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [change, setChange] = useState<Change | null>(null);
  const [note, setNote] = useState<ReviewText | null>(null);
  // zeta's own reason for a refusal: Details only
  const [reason, setReason] = useState<string | null>(null);
  const [stale, setStale] = useState(false);
  const [asking, setAsking] = useState<{ enabled: boolean; key: number } | null>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const generation = useRef(0);
  // a write that asked for a reread: the state it saw, to tell when another tab changed it meanwhile
  const landing = useRef<TelemetryState | null>(null);
  const reread = useCallback(() => {
    const mine = ++generation.current;
    // the live client: a write that took control replaced the socket this page read with
    readHomeSettings(live() ?? client).then(
      (settings) => { if (mine === generation.current) setLoad({ kind: "ready", settings }); },
      (error) => { if (mine === generation.current) setLoad({ kind: "failed", unsafe: (error as { data?: { code?: unknown } })?.data?.code === "settings_unsafe" }); });
  }, [client, live]);
  useEffect(() => {
    reread();
    // zeta sends no change event: read again when the tab comes back
    window.addEventListener("focus", reread);
    return () => { generation.current++; window.removeEventListener("focus", reread); };
  }, [reread]);
  useLayoutEffect(() => {
    if (load.kind !== "ready" || landing.current === null) return;
    const changed = load.settings.telemetry !== landing.current;
    landing.current = null;
    if (!changed) return;
    // the review closed with the old state: say the state changed and focus the switch
    setStale(true);
    setNote(STALE);
    setAsking(null);
    toggle.current?.focus();
  }, [load]);

  const settings = load.kind === "ready" ? load.settings : null;
  const on = settings?.telemetry === "on" || settings?.telemetry === "custom-on";
  const op = (before: HomeSettings, enabled: boolean) => {
    const attempt = telemetryChange({ before, enabled, withControl, live, reread: () => { landing.current = before.telemetry; reread(); },
      refused: setReason,
      committed: (next, restart) => { generation.current++; setNote(null); setReason(null); setLoad({ kind: "ready", settings: next }); setChange({ enabled, restart }); } });
    const settle = (result: Attempt) => {
      const failed = result.status === "failed" ? result : null;
      // a refusal with zeta's own reason, and a stale change, stay under the switch after the review closes
      setNote(failed?.message && (enabled || failed.reason === "changed") ? failed.message : null);
      setStale(failed?.reason === "changed");
      if (failed?.reason === "changed") { setAsking(null); toggle.current?.focus(); }
      return result;
    };
    return {
      execute: async () => { setChange(null); setReason(null); return settle(await attempt.execute()); },
      checkResult: async () => settle(await attempt.checkResult()),
    };
  };
  const close = () => setAsking(null);
  const opener = () => toggle.current;
  let line: ReactNode;
  if (load.kind === "loading") line = <span className="tm-setting-skeleton" aria-label="Checking the saved setting" />;
  else if (load.kind === "failed") line = <>{load.unsafe ? "Zeta will not change its settings file: it is a link or a shared file." : "Could not read this setting from zeta."}
    {!load.unsafe && <Button variant="ghost" onClick={reread}>Try again</Button>}</>;
  else line = settings!.malformed && !settings!.editable ? "Zeta's settings file has an error. Zeta will not start until it is fixed."
    : telemetryLine(settings!.telemetry, recording, change?.enabled ?? null);

  return <section className="tm-setting" aria-labelledby={`${id}-label`}>
    <div className="tm-setting-row">
      {heading}
      <Toggle ref={toggle} label="Record telemetry" describedBy={`${id}-line`} checked={on} disabled={!settings?.editable} surface={WRITE_SURFACE.settingsTelemetry}
        onChange={() => { if (settings?.editable) { setNote(null); setAsking((now) => ({ enabled: !on, key: (now?.key ?? 0) + 1 })); } }} />
    </div>
    <p id={`${id}-line`} className="tm-setting-line" role="status">{line}</p>
    {settings && asking && !asking.enabled && settings.telemetry === "on" && <Confirmation key={asking.key} level={1} kind="telemetryOff" surface={WRITE_SURFACE.settingsTelemetry}
      external={{ onKeep: close, opener }} action={reviewText("Turn off")} keep={reviewText("Keep on")}
      effect={reviewText("Turn off telemetry? Recording stops after zeta restarts. What it recorded stays.")}
      onCommitted={() => { close(); toggle.current?.focus(); }} {...op(settings, false)} />}
    {settings && asking?.enabled && settings.telemetry === "off" && <Confirmation key={asking.key} level={2} kind="telemetryOn" surface={WRITE_SURFACE.settingsTelemetry}
      external={{ onKeep: close, opener }} title={reviewText("Turn on telemetry?")}
      effect={reviewText("Zeta will record how long things take and how many tokens they use, never what you or the agents write.")}
      scope={reviewText("Every zeta on this computer.")} current={reviewText("Off")} after={reviewText("On after zeta restarts")}
      undo={reviewText("Turn it off here at any time.")}
      details={<details className="ui-details confirmation-details"><summary>Details</summary><p>Saves [otel] in settings.toml in your zeta home and sends traces to the built-in receiver on 127.0.0.1:4323. Zeta needs zeta[otel] installed; this zeta checks itself first and refuses with the reason here. Another zeta install without zeta[otel] will not start until you turn this off.</p></details>}
      proof={{ kind: "scope", label: reviewText("I understand this applies to every zeta on this computer.") }}
      action={reviewText("Turn on telemetry")} keep={reviewText("Keep it off")} {...op(settings, true)} />}
    {note && <p className="tm-setting-note" tabIndex={-1} role={stale ? "alert" : "status"}>{note}</p>}
    <details className="ui-details tm-setting-details">
      <summary>Details</summary>
      <TelemetryDetails settings={settings} change={change} reason={reason} />
    </details>
  </section>;
}

function TelemetryDetails({ settings, change, reason }: { settings: HomeSettings | null; change: Change | null; reason: string | null }) {
  const custom = settings?.telemetry === "custom-on" || settings?.telemetry === "custom-off";
  return <>
    <p>The choice is saved in <code>settings.toml</code> in your zeta home, as an <code>[otel]</code> endpoint. Zeta sends telemetry to the built-in receiver on <code>127.0.0.1:4323</code>; it stays on this computer.</p>
    {custom && <p>This <code>settings.toml</code> uses a custom endpoint. Change it there.</p>}
    {settings?.malformed && <p>Zeta reports an error in <code>settings.toml</code>.</p>}
    {(settings?.telemetry === "on" || settings?.telemetry === "custom-on") && <p>Zeta needs <code>zeta[otel]</code> installed. Another zeta install without it will not start until you turn this off.</p>}
    {reason && <p>Zeta said: {reason}</p>}
    {change && <p>{restartText(change.restart)} Achilles reconnects by itself.</p>}
  </>;
}

/** Which zeta processes must restart to use a change. Session ids appear only here, in Details. */
export function restartText(restart: Restart) {
  if (!restart) return "Restart zeta serve and every running zeta session to finish.";
  const { sessions, complete } = restart;
  const list = sessions.length === 0 ? "Restart zeta serve to finish."
    : `Restart zeta serve and ${sessions.length} running zeta ${sessions.length === 1 ? "session" : "sessions"} (${sessions.map((session) => session.slice(0, 8)).join(", ")}) to finish.`;
  return complete ? list : `${list} Zeta stopped looking after 1 s; other running sessions may also need a restart.`;
}
