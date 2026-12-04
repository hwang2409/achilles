import { useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { flushSync } from "react-dom";
import type { ZetaClient } from "@fulcrum/zeta";
import { Button } from "../layout/Button";
import { Icon } from "../layout/Icon";
import { RouteLink, type OpenDestination } from "../layout/RouteLink";
import { Accounts } from "../accounts/Accounts";
import { createAccountLogin } from "../accounts/accountLogin";
import { returnTarget } from "../accounts/returnPath";
import { approvalLabel, confirmApprovalDefault, isApprovalMode, supportsFeature, type ApprovalMode, type Connection } from "../zeta/connection";
import { liveConnection } from "../zeta/live";
import { allowNotifications, notificationsSupported } from "../notify";
import { sizes, themes, updateSettings, useSettings, type Theme } from "./settingsStore";
import "./settings.css";

const themeLabel: Record<Theme, string> = { dark: "Dark", light: "Light", system: "System" };
const themeNote: Record<Theme, string> = { dark: "Always dark.", light: "Always light.", system: "Follows the OS setting." };
const sections = [["general", "General"], ["model", "Model"], ["accounts", "Accounts"]] as const;
type Section = (typeof sections)[number][0];
const sectionOf = (hash: string) => sections.find(([id]) => `#${id}` === hash)?.[0] ?? null;

// one sign-in owner per document: a sign-in started here keeps its status when Settings closes and opens again
let login: ReturnType<typeof createAccountLogin> | null = null;
const accountLogin = () => login ??= createAccountLogin(liveConnection());

/** The address follows the open section. On a narrow screen opening one adds a history entry, so Back (and the
 * in-app way up) returns to the list; elsewhere the entry is replaced. `pushed`: this tab added the current entry. */
function sectionHistory(pushed: { current: boolean }, next: Section | null, narrow: boolean) {
  if (next && narrow && !pushed.current) {
    pushed.current = true;
    history.pushState(null, "", `#${next}`);
  } else if (next) history.replaceState(null, "", `#${next}`);
  else if (pushed.current) {
    pushed.current = false;
    history.back();
  } else history.replaceState(null, "", location.pathname + location.search);
}

/** Settings as a tab: a section list beside the open section; on a narrow screen the list, then one section at a time. */
export function Settings({ open }: { open: OpenDestination }) {
  const [back] = useState(() => returnTarget(location.search));
  const [section, setSection] = useState<Section>(() => back ? "accounts" : sectionOf(location.hash) ?? "general");
  // narrow screens show the list or one section; arriving for a section (#model, #accounts) goes straight to it
  const [drilled, setDrilled] = useState(section !== "general");
  // whether this tab added the open section's history entry, so the in-app way up is Back
  const pushed = useRef(false);
  const nav = useRef<HTMLElement>(null);
  const body = useRef<HTMLDivElement>(null);
  // the address names the open section: Back, Forward, and a typed or linked hash open what it names
  useEffect(() => {
    const sync = () => {
      const id = sectionOf(location.hash);
      if (id) setSection(id);
      else pushed.current = false;
      setDrilled(id !== null);
    };
    addEventListener("popstate", sync);
    return () => removeEventListener("popstate", sync);
  }, []);
  useEffect(() => {
    if (location.hash === "#model") body.current?.querySelector<HTMLElement>("#model-title")?.focus();
  }, []);
  const backLink = back && <RouteLink className="btn set-back" item={back} open={open}>Back to the {back.kind}</RouteLink>;
  // on a narrow screen the clicked control hides with its column: focus goes to what the other column shows, and
  // opening a section is a history entry, so Back returns to the list
  const show = (next: Section | null, from: HTMLElement) => {
    flushSync(() => { if (next) setSection(next); setDrilled(next !== null); });
    const narrow = from.offsetParent === null;
    sectionHistory(pushed, next, narrow);
    if (narrow) (next ? body.current?.querySelector("h1") : nav.current?.querySelector<HTMLElement>("[aria-current]"))?.focus();
  };
  return <div className="set" data-drilled={drilled}>
    <nav ref={nav} className="set-nav" aria-label="Settings sections">
      <h1 className="set-nav-title">Settings</h1>
      {sections.map(([id, label]) => <Button key={id} className="row" aria-current={id === section ? "page" : undefined}
        onClick={(event) => show(id, event.currentTarget)}>{label}<Icon name="right" small /></Button>)}
    </nav>
    <div ref={body} className="set-body"><div className="set-inner">
      <div className="set-top">
        <Button className="btn set-up" onClick={(event) => show(null, event.currentTarget)}><Icon name="left" small />Settings</Button>
        {section === "accounts" && backLink}
      </div>
      {section === "general" ? <General /> : section === "model" ? <Model connection={liveConnection()} />
        : <Accounts connection={liveConnection()} login={accountLogin()} returnTo={back?.kind} />}
    </div></div>
  </div>;
}

function Field({ label, description, children }: { label: string; description: ReactNode; children: ReactNode }) {
  return <div className="opt"><div><span>{label}</span><small>{description}</small></div>{children}</div>;
}

function Select({ children, ...props }: React.ComponentProps<"select">) {
  return <span className="select-wrap"><select {...props}>{children}</select><Icon name="down" small /></span>;
}

function General() {
  const settings = useSettings();
  return <section className="set-section" aria-labelledby="general-title">
    <h1 id="general-title" tabIndex={-1}>General</h1>
    <h2>Appearance</h2>
    <Field label="Theme" description={themeNote[settings.theme]}><Select aria-label="Theme" value={settings.theme} onChange={(event) => {
      const theme = themes.find((value) => value === event.target.value);
      if (theme) updateSettings({ theme });
    }}>{themes.map((theme) => <option key={theme} value={theme}>{themeLabel[theme]}</option>)}</Select></Field>
    <Field label="Transcript text size" description="Applies to the transcript and the message box."><Select aria-label="Transcript text size" value={settings.size} onChange={(event) => {
      const size = sizes.find((value) => value === Number(event.target.value));
      if (size) updateSettings({ size });
    }}>{sizes.map((size) => <option key={size} value={size}>{size} px</option>)}</Select></Field>
    <h2>Message box</h2>
    <Field label="Send with Enter" description={settings.enterSends ? "Enter sends. Shift+Enter starts a new line." : "Enter starts a new line. Ctrl or Command+Enter sends."}>
      <input type="checkbox" role="switch" className="switch" aria-label="Send with Enter" checked={settings.enterSends} onChange={(event) => updateSettings({ enterSends: event.target.checked })} /></Field>
    <Field label="Vim keys" description="Escape goes to normal mode. Escape again leaves the box.">
      <input type="checkbox" role="switch" className="switch" aria-label="Vim keys" checked={settings.vim} onChange={(event) => updateSettings({ vim: event.target.checked })} /></Field>
    <h2>Notifications</h2>
    <Notifications on={settings.notify} />
  </section>;
}

// turning it on asks the browser once (only while it has not answered); a refusal leaves it off and says where to allow it.
// the switch stays enabled while the browser asks, so focus stays on it
function Notifications({ on }: { on: boolean }) {
  const [asked, setAsked] = useState(false);
  const supported = notificationsSupported();
  const blocked = supported && Notification.permission === "denied";
  // the setting alone is not "on": the site permission can be reset after it was given
  const showing = on && supported && Notification.permission === "granted";
  const explanation = !supported ? "This browser cannot show notifications."
    : blocked ? "The browser blocks notifications for this site. Allow them in its site settings, then turn this on."
    : showing ? "A hidden tab tells you when a chat needs you or finishes."
    : on ? "Off: the browser has no permission now. Turn this on to ask again." : "Off. Turning it on asks the browser for permission.";
  const change = async (next: boolean) => {
    if (!next) { updateSettings({ notify: false }); return; }
    if (asked) return;
    setAsked(true);
    try { if (await allowNotifications()) updateSettings({ notify: true }); } finally { setAsked(false); }
  };
  return <Field label="Show notifications" description={explanation}>
    <input type="checkbox" role="switch" className="switch" aria-label="Show notifications" checked={showing} disabled={!supported} onChange={(event) => void change(event.target.checked)} /></Field>;
}

type Defaults = { model: string | null; provider: string | null; depth: number; effectiveModel: string | null };

/** zeta's `state_settings` answer, or null when it is unreadable. Outside input: only these fields are kept. */
export function parseDefaults(result: unknown): Defaults | null {
  const value = result as Record<string, unknown> | null;
  if (value === null || typeof value !== "object") return null;
  const { model, provider, max_depth: depth, effective } = value;
  const optional = (item: unknown): item is string | null => item === null || typeof item === "string";
  if (!optional(model) || !optional(provider) ||
      typeof depth !== "number" || !Number.isSafeInteger(depth) || depth < 0) return null;
  // the model a new chat really gets, when zeta reports it (serve flags and project settings can beat settings.toml)
  const resolved = effective !== null && typeof effective === "object" ? (effective as { model?: unknown }).model : undefined;
  return { model, provider, depth, effectiveModel: typeof resolved === "string" && resolved !== "" ? resolved : null };
}

// `state_settings` errors name only the kind: say what that kind is true for
const defaultsFailure = (error: unknown) => {
  const code = (error as { data?: { code?: unknown } } | null)?.data?.code;
  return code === "corrupt_state" ? "Zeta reports that settings.toml or its stored state is invalid."
    : code === "state_unavailable" ? "Zeta could not read them right now. Try again later." : "Zeta's answer could not be read.";
};

type Read<T> = { kind: "loading" } | { kind: "failed"; detail: string } | { kind: "ready"; value: T };

/** Reads once per live client; a new client (a reconnect) reads again. */
function useZetaRead<T>(client: ZetaClient | null, feature: string, read: (client: ZetaClient) => Promise<T>, failure: (error: unknown) => string) {
  const [state, setState] = useState<{ client: ZetaClient; read: Read<T> } | null>(null);
  const supported = !!client && supportsFeature(client, feature);
  useEffect(() => {
    if (!client || !supported) return;
    let live = true;
    setState({ client, read: { kind: "loading" } });
    read(client).then((value) => { if (live) setState({ client, read: { kind: "ready", value } }); },
      (error) => { if (live) setState({ client, read: { kind: "failed", detail: failure(error) } }); });
    return () => { live = false; };
  }, [client, supported]);
  const replace = (read: Read<T>) => setState((current) => client && current?.client === client ? { client, read } : current);
  return { supported, read: state?.client === client ? state.read : { kind: "loading" } as Read<T>, replace };
}

function readApproval(client: ZetaClient, result: unknown, reading = false) {
  const value = result as { revision?: unknown; settings_malformed?: unknown; settings?: { approval?: { default?: unknown; effective_default?: unknown } } } | null;
  const saved = value?.settings?.approval?.default;
  const effective = value?.settings?.approval?.effective_default;
  const revision = value?.revision;
  if (typeof revision !== "string" || !/^sha256:[0-9a-f]{64}$/.test(revision) ||
      (reading && value?.settings_malformed !== false) || !isApprovalMode(saved) || !isApprovalMode(effective)) {
    throw new Error("Unreadable approval default");
  }
  confirmApprovalDefault(client, effective);
  return { revision, saved, effective };
}

const getApproval = async (client: ZetaClient) => readApproval(client, await client.request("home_settings_get", {}), true);
const approvalReadFailure = () => "Could not read the default from Zeta. Check its home settings or reopen this page.";

function ApprovalDefault({ client, writable }: { client: ZetaClient | null; writable: boolean }) {
  const description = useId();
  const { supported, read, replace } = useZetaRead(client, "home_settings_v1", getApproval, approvalReadFailure);
  const [write, setWrite] = useState<{ client: ZetaClient; error?: string } | null>(null);
  const writing = write?.client === client && !write.error;
  const error = write?.client === client ? write.error : undefined;
  const update = async (mode: ApprovalMode) => {
    if (!client || !writable || read.kind !== "ready" || writing || mode === read.value.saved) return;
    setWrite({ client });
    let error: string | undefined;
    try {
      const result = await client.request("home_settings_update", {
        expected_revision: read.value.revision, changes: [{ key: "approval.default", value: mode }],
      });
      replace({ kind: "ready", value: readApproval(client, result) });
    } catch (caught) {
      if ((caught as { data?: { code?: unknown } } | null)?.data?.code === "stale_revision") {
        try {
          replace({ kind: "ready", value: await getApproval(client) });
          error = "The default changed elsewhere. Review it and select again.";
        } catch {
          replace({ kind: "failed", detail: approvalReadFailure() });
        }
      } else error = "Could not save the default. Try again.";
    } finally {
      setWrite((current) => current?.client !== client ? current : error ? { client, error } : null);
    }
  };
  const value = read.kind === "ready" ? read.value : null;
  return <>
    <Field label="Default tool access" description={<span id={description}>
      {value && <>New chats use <strong>{approvalLabel(value.effective)}</strong> now. {value.effective !== value.saved && <>Saved preference: {approvalLabel(value.saved)}. </>}</>}
      The default is stored in the Zeta home and also applies to other Zeta sessions that use the same home. Existing chats keep their mode.
    </span>}>
      {value ? <Select aria-label="Saved default tool access" aria-describedby={description} value={value.saved} disabled={!writable || writing}
        onChange={(event) => { if (isApprovalMode(event.target.value)) void update(event.target.value); }}>
        <option value="ask">Ask first</option><option value="allow">Yolo</option>
      </Select> : <span className="set-value set-value-dim" role="status">{!client ? "Not connected"
        : !supported ? "Update Zeta to change this" : read.kind === "failed" ? "Unavailable" : "Loading…"}</span>}
    </Field>
    {writing && <p className="account-note" role="status">Saving default…</p>}
    {value && !writable && <p className="account-note">Connect as a controller to change the saved default.</p>}
    {(error || (supported && read.kind === "failed")) && <p className="account-note" role="alert">{error || (read.kind === "failed" && read.detail)}</p>}
  </>;
}

// a project server waiting for trust gives new chats no tools; zeta names it "pending trust"
async function pendingTrust(client: ZetaClient) {
  const result = await client.request("mcp_server_list", { scope: "effective" }) as { data?: { items?: unknown } } | null;
  const items = Array.isArray(result?.data?.items) ? result.data.items as Array<Record<string, unknown> | null> : [];
  return items.filter((item) => item?.status === "pending trust" && typeof item.name === "string").map((item) => item!.name as string);
}

export function Model({ connection }: { connection: Pick<Connection, "client" | "state" | "subscribe"> }) {
  useSyncExternalStore(connection.subscribe, () => connection.state);
  const client = connection.client;
  const defaults = useZetaRead(client, "state_read_v1", async (zeta) => {
    const parsed = parseDefaults(await zeta.request("state_settings", { collection: "mcp", limit: 1 }));
    if (!parsed) throw new Error("unreadable");
    return parsed;
  }, defaultsFailure);
  const trust = useZetaRead(client, "mcp_management_v1", pendingTrust, () => "");
  const offline = !client ? (connection.state.phase === "connecting" ? "Connecting to zeta…" : "Zeta is not connected. Achilles retries by itself.")
    : !defaults.supported ? "Update zeta to see this." : null;
  const shown = (render: (value: Defaults) => ReactNode) => offline ? <span className="set-value-dim">{offline}</span>
    : defaults.read.kind === "loading" ? <span className="set-value-dim" role="status">Loading…</span>
    : defaults.read.kind === "failed" ? <span className="set-value-dim">Could not read this from zeta.</span> : render(defaults.read.value);
  const ready = !offline && defaults.read.kind === "ready" ? defaults.read.value : null;
  return <section className="set-section" aria-labelledby="model-title">
    <h1 id="model-title" tabIndex={-1}>Model</h1>
    <h2>New chats</h2>
    <Field label="Default model" description={ready && !ready.model && !ready.effectiveModel ? "Zeta picks it when a chat starts." : "Zeta's setting. Change it in zeta."}>
      <span className="set-value">{shown(({ model, effectiveModel }) => model ?? (effectiveModel ? `Default (${effectiveModel})` : "Zeta's default"))}</span>
    </Field>
    <Field label="Provider" description="The service zeta sends new chats to.">
      <span className="set-value">{shown(({ provider }) => provider ?? "Zeta's default")}</span>
    </Field>
    <ApprovalDefault client={client} writable={connection.state.phase === "connected" && connection.state.authority === "controller"} />
    {defaults.read.kind === "failed" && !offline && <p className="account-note" role="alert">Could not read zeta's defaults. {defaults.read.detail}</p>}
    {ready && <details className="set-details"><summary>Details</summary>
      <p>Agents can start helpers up to {ready.depth} {ready.depth === 1 ? "level" : "levels"} down.</p>
    </details>}
    {trust.read.kind === "ready" && trust.read.value.length > 0 && <div className="set-trust" role="note">
      <h2>Tools waiting for trust</h2>
      <p>New chats get no tools from {trust.read.value.length === 1 ? "this project server" : `these ${trust.read.value.length} project servers`} until you trust {trust.read.value.length === 1 ? "it" : "them"}: {trust.read.value.map((name, index) => <span key={name}>{index > 0 && ", "}<code>{name}</code></span>)}.</p>
      <p>Trust a server in zeta: run <code>zeta mcp trust &lt;name&gt;</code> in a terminal, or <code>/mcp trust &lt;name&gt;</code> in a chat. Start a new chat after that.</p>
    </div>}
  </section>;
}
