import { useEffect, useId, useState, type ReactNode } from "react";
import type { ZetaClient } from "@fulcrum/zeta";
import { LookSettings, NewChatBrowserSettings, Row, WorkSettings } from "./BrowserSettings";
import { ModuleFrame } from "../surface/ModuleState";
import { supportsFeature } from "../zeta";
import "./settings-place.css";

type Props = { client: ZetaClient | null; connecting: boolean; controller: boolean };

/** General: this browser's look, how new chats start, and what happens while you work. Plain words first; zeta's file
 * names and keys only behind "Details". */
export function SettingsModule({ client, connecting, controller }: Props) {
  const forced = useServerForcesAsk();
  return <ModuleFrame title="General" subtitle="How achilles looks in this browser, and how new chats start.">
    <div className="sp">
      <div className="sp-content">
        <Group id="look" title="Look" helper="Only this browser."><LookSettings canWrite={controller} /></Group>
        <Group id="new-chats" title="New chats" helper="Applies to chats you start from this browser.">
          <div className="settings-content">
            <NewChatBrowserSettings canWrite={controller} forced={forced} />
            <ZetaDefaults client={client} connecting={connecting} />
          </div>
        </Group>
        <Group id="while-you-work" title="While you work" helper="Only this browser."><WorkSettings /></Group>
      </div>
    </div>
  </ModuleFrame>;
}

function Group({ id, title, helper, children }: { id: string; title: string; helper: string; children: ReactNode }) {
  const heading = useId();
  return <section id={id} className="sp-group" aria-labelledby={heading}>
    <div className="sp-group-head"><h2 id={heading}>{title}</h2><p className="sp-dim">{helper}</p></div>
    {children}
  </section>;
}

// ACHILLES_APPROVAL=ask makes every chat ask; the server says so only on a page record, so read the home page's
function useServerForcesAsk() {
  const [forced, setForced] = useState(false);
  useEffect(() => {
    let live = true;
    fetch("/api/pages/home", { cache: "no-store" }).then((response) => response.ok ? response.json() : null)
      .then((page: { approval_mode?: unknown } | null) => { if (live) setForced(page?.approval_mode === "ask"); }, () => {});
    return () => { live = false; };
  }, []);
  return forced;
}

type Defaults = { model: string | null; provider: string | null; approval: "allow" | "ask" | null; depth: number; effectiveModel: string | null };

export function parseDefaults(result: unknown): Defaults | null {
  const value = result as Record<string, unknown> | null;
  if (value === null || typeof value !== "object") return null;
  const { model, provider, approval_mode: approval, max_depth: depth, effective } = value;
  const optional = (item: unknown): item is string | null => item === null || typeof item === "string";
  if (!optional(model) || !optional(provider) || !(approval === null || approval === "allow" || approval === "ask") ||
      typeof depth !== "number" || !Number.isSafeInteger(depth) || depth < 0) return null;
  // the model a new chat really gets, when zeta reports it (serve flags and project settings can beat settings.toml)
  const resolved = effective !== null && typeof effective === "object" ? (effective as { model?: unknown }).model : undefined;
  return { model, provider, approval, depth, effectiveModel: typeof resolved === "string" && resolved !== "" ? resolved : null };
}

// `state_settings` errors name only the kind: say what that kind is true for
export function defaultsFailure(error: unknown) {
  const code = (error as { data?: { code?: unknown } } | null)?.data?.code;
  return code === "corrupt_state" ? "Zeta reports that settings.toml or its stored state is invalid."
    : code === "state_unavailable" ? "Zeta could not read them right now. Reload the page to try again."
    : "Zeta's answer could not be read.";
}

type Read = { kind: "offline"; text: string } | { kind: "loading" } | { kind: "failed"; detail: string } | { kind: "ready"; defaults: Defaults };

/** The zeta half of "New chats": the default model and the nesting depth, read-only. */
function ZetaDefaults({ client, connecting }: { client: ZetaClient | null; connecting: boolean }) {
  const [read, setRead] = useState<Read>({ kind: "loading" });
  const supported = client !== null && supportsFeature(client, "state_read_v1");
  useEffect(() => {
    if (!client || !supported) return;
    let live = true;
    setRead({ kind: "loading" });
    client.request("state_settings", { collection: "mcp", limit: 1 }).then(
      (result) => { if (live) { const defaults = parseDefaults(result); setRead(defaults ? { kind: "ready", defaults } : { kind: "failed", detail: defaultsFailure(null) }); } },
      (error) => { if (live) setRead({ kind: "failed", detail: defaultsFailure(error) }); });
    return () => { live = false; };
  }, [client, supported]);
  const shown: Read = !client ? { kind: "offline", text: connecting ? "Connecting to zeta…" : "Zeta is not connected. Retrying." }
    : !supported ? { kind: "offline", text: "Update zeta to see this." } : read;
  const value = (ready: (defaults: Defaults) => ReactNode) => shown.kind === "ready" ? ready(shown.defaults)
    : shown.kind === "loading" ? <span className="sp-skeleton" aria-label="Loading" />
    : <span className="sp-dim">{shown.kind === "offline" ? shown.text : "Could not read this from zeta."}</span>;
  return <>
    <Row title="Default model">
      <p className="sp-value">{value(({ model, effectiveModel }) => model ?? (effectiveModel ? `Default (${effectiveModel})` : "Zeta's default"))}</p>
      {shown.kind === "ready" && !shown.defaults.model && !shown.defaults.effectiveModel && <p className="sp-dim">Zeta picks it when a chat starts.</p>}
    </Row>
    <Row title="How deep agents can nest">
      <p className="sp-value">{value(({ depth }) => `${depth} ${depth === 1 ? "level" : "levels"}`)}</p>
      <p className="sp-dim">An agent can start helpers up to this many levels down.</p>
    </Row>
    {(shown.kind === "ready" || shown.kind === "failed") && <details className="ui-details">
      <summary>Details</summary>
      {shown.kind === "ready" ? <SavedDefaults defaults={shown.defaults} /> : <p>Could not read zeta's defaults. {shown.detail}</p>}
    </details>}
  </>;
}

function SavedDefaults({ defaults: { model, provider, approval, depth } }: { defaults: Defaults }) {
  const set = (name: string, value: string | null) => value === null ? <><code>{name}</code> not set</> : <><code>{name}</code> = <code>{value}</code></>;
  return <>
    <p>Saved in <code>settings.toml</code> in your zeta home: {set("model", model)}, {set("provider", provider)}, {set("agents.max_depth", String(depth))}, {set("yolo", approval === null ? null : String(approval === "allow"))}.</p>
    <p>Zeta in a terminal: {approval === "allow" ? "runs tools without asking" : approval === "ask" ? "asks before tools run" : "not set, so it asks before tools run"}. Chats in achilles use “Ask before running tools” above.</p>
    <p>Change these in <code>settings.toml</code>. Achilles reads them; it does not change them.</p>
  </>;
}
