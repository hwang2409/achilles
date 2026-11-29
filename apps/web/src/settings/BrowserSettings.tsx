import { Button } from "../surface/Button";
import { useId, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from "react";
import {
  themeChoices,
  resetSettings,
  resetTarget,
  updateSettings,
  useSettings,
  type CodeFont,
  type Density,
  type Settings,
  type ThemeChoice,
  type UiFont,
} from "../settings";
import { allowNotifications, notificationsSupported } from "../notify";
import "../surface/confirmation.css";
import { Segmented } from "../surface/Tabs";
import { WRITE_SURFACE } from "../writeSurfaces";
import "./browser-settings.css";

const swatches = ["bg", "fg", "accent", "ok", "warn", "danger"];
const uiFonts: Array<[UiFont, string]> = [["geist", "Geist"], ["system", "System"], ["jetbrains-mono", "JetBrains Mono"], ["ibm-plex-sans", "IBM Plex Sans"], ["inter", "Inter"]];
const codeFonts: Array<[CodeFont, string]> = [["jetbrains-mono", "JetBrains Mono"], ["ibm-plex-mono", "IBM Plex Mono"], ["system-mono", "System monospace"]];
const densities: Array<[Density, string]> = [["comfortable", "Comfortable"], ["compact", "Compact"]];
const themeLabels: Record<ThemeChoice, string> = { auto: "System", "g1-light": "Light", "g1-dark": "Dark" };

function Swatch({ theme }: { theme: ThemeChoice }) {
  return <span className="settings-swatch" aria-hidden="true" data-achilles-theme={theme}>
    {swatches.map((name) => <span key={name} style={{ background: `var(--fulcrum-${name})` }} />)}
  </span>;
}

// every choice here is one option of a few: a radio group, so arrow keys move and Tab leaves the group
function ThemeList({ value, onChange }: { value: ThemeChoice; onChange(value: ThemeChoice): void }) {
  return <Segmented className="theme-options" label="Theme" value={value} onChange={onChange}
    options={themeChoices.map((theme) => ({ value: theme, label: <><span>{themeLabels[theme]}</span><Swatch theme={theme} /></> }))} />;
}

function Segments<T extends string | number>({ label, value, choices, onChange, surface }: { label: string; value: T; choices: Array<[T, string]>; onChange(value: T): void; surface: string }) {
  return <Segmented className="settings-segments" label={label} value={value} onChange={onChange} data-write-surface={surface}
    options={choices.map(([choice, text]) => ({ value: choice, label: text }))} />;
}

export function Toggle({ label, checked, onChange, disabled, surface, describedBy, ref }: { label: string; checked: boolean; onChange(value: boolean): void; disabled?: boolean; surface: string; describedBy?: string; ref?: Ref<HTMLButtonElement> }) {
  return <button ref={ref} className="settings-toggle" type="button" role="switch" aria-label={label} aria-checked={checked} aria-describedby={describedBy} disabled={disabled} data-write-surface={surface} onClick={() => onChange(!checked)}><span /></button>;
}

export function Row({ title, description, children }: { title: string; description?: string; children: ReactNode }) {
  return <section className="settings-row"><div className="settings-row-label"><h3>{title}</h3>{description && <p>{description}</p>}</div><div>{children}</div></section>;
}

const LOCKED = "Only a tab that controls zeta can change this.";

// "ask" is the stored auto-approve default, inverted. turning it off lets new chats run tools without asking, so it goes
// through a confirm; turning it on does not. the switch stays mounted in both states, so focus stays on it; the bar opens below it.
function AskBeforeTools({ autoApprove, canWrite, forced }: { autoApprove: boolean; canWrite: boolean; forced: boolean }) {
  const toggle = useRef<HTMLButtonElement>(null);
  const allow = useRef<HTMLButtonElement>(null);
  const bar = useRef<HTMLDivElement>(null);
  const [asking, setAsking] = useState(false);
  const effectId = useId();
  const lineId = useId();
  useLayoutEffect(() => { if (autoApprove) setAsking(false); }, [autoApprove]);
  // at 390 px the bar opens below the fold; bring "keep asking" into view too
  useLayoutEffect(() => { if (asking) { allow.current?.focus(); bar.current?.scrollIntoView({ block: "nearest" }); } }, [asking]);
  const close = (allowTools: boolean) => {
    if (allowTools && canWrite) updateSettings({ autoApproveDefault: true });
    setAsking(false);
    toggle.current?.focus();
  };
  const ask = forced || !autoApprove;
  const explanation = forced ? "This server always asks before tools run." : !canWrite ? LOCKED
    : ask ? "Agents wait for your OK before each tool." : "Agents run tools without asking.";
  return <div className="settings-auto-approve">
    <div className="setting-explanation"><Toggle ref={toggle} label="Ask before running tools" describedBy={lineId} checked={ask} disabled={!canWrite || forced} surface={WRITE_SURFACE.settingsAutoApprove}
      onChange={(next) => { if (!canWrite || forced) return; if (next) updateSettings({ autoApproveDefault: false }); else setAsking(true); }} /><span id={lineId}>{explanation}</span></div>
    {asking && !autoApprove && canWrite && <div ref={bar} className="confirmation-inline"><div role="group" className="confirmation-bar" aria-labelledby={effectId}
      onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(false); } }}>
      <p id={effectId}>New chats will run tools without asking.</p>
      <div className="confirmation-actions">
        <button ref={allow} type="button" className="ui-button ui-button-primary" onClick={() => close(true)}>Run without asking</button>
        <button type="button" onClick={() => close(false)}>Keep asking</button>
      </div>
    </div></div>}
  </div>;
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
    : showing ? "On. A hidden tab tells you when a chat needs you or finishes."
    : on ? "Off: the browser has no permission now. Turn this on to ask again." : "Off. Turning it on asks the browser for permission.";
  const change = async (next: boolean) => {
    if (!next) { updateSettings({ notify: false }); return; }
    if (asked) return;
    setAsked(true);
    try { if (await allowNotifications()) updateSettings({ notify: true }); } finally { setAsked(false); }
  };
  return <div className="setting-explanation"><Toggle label="Notifications" checked={showing} disabled={!supported} surface={WRITE_SURFACE.settingsNotify} onChange={(next) => void change(next)} /><span>{explanation}</span></div>;
}

/** How achilles looks in this browser, and the reset of this browser's settings. `canWrite`: this tab controls zeta. */
export function LookSettings({ canWrite }: { canWrite: boolean }) {
  const settings = useSettings();
  // aria-disabled, not disabled, once reset is done: a disabled button would drop focus to the page
  const resetDone = JSON.stringify(settings) === JSON.stringify(resetTarget(settings));
  return <div className="settings-content">
    <Row title="Theme" description="System follows your device."><div data-write-surface={WRITE_SURFACE.settingsTheme}><ThemeList value={settings.theme} onChange={(theme) => updateSettings({ theme })} /></div></Row>
    <Row title="Text font"><Segments label="Text font" value={settings.uiFont} choices={uiFonts} surface={WRITE_SURFACE.settingsUiFont} onChange={(uiFont) => updateSettings({ uiFont })} /></Row>
    <Row title="Code font"><Segments label="Code font" value={settings.codeFont} choices={codeFonts} surface={WRITE_SURFACE.settingsCodeFont} onChange={(codeFont) => updateSettings({ codeFont })} /></Row>
    <Row title="Text size"><Segments label="Text size" value={settings.size} choices={([13, 14, 15, 16] as Settings["size"][]).map((size) => [size, String(size)])} surface={WRITE_SURFACE.settingsSize} onChange={(size) => updateSettings({ size })} /></Row>
    <Row title="Spacing"><Segments label="Spacing" value={settings.density} choices={densities} surface={WRITE_SURFACE.settingsDensity} onChange={(density) => updateSettings({ density })} /></Row>
    <div className="settings-reset">
      {/* a real button in full ink: at the defaults it says so beside it, it does not grey out (U4a strict pass) */}
      <Button data-write-surface={WRITE_SURFACE.settingsReset} onClick={() => { if (canWrite && !resetDone) resetSettings(); }} disabled={!canWrite} aria-disabled={resetDone || undefined}>Reset to defaults</Button>
      <span>{!canWrite ? LOCKED : resetDone ? "These are the defaults. “Ask before running tools” stays as it is." : "“Ask before running tools” stays as it is."}</span>
    </div>
  </div>;
}

/** The browser half of "New chats": whether new chats ask before tools run. `forced`: the server always asks. */
export function NewChatBrowserSettings({ canWrite, forced }: { canWrite: boolean; forced: boolean }) {
  const settings = useSettings();
  return <Row title="Ask before running tools"><AskBeforeTools autoApprove={settings.autoApproveDefault} canWrite={canWrite} forced={forced} /></Row>;
}

/** What happens in this browser while you work. */
export function WorkSettings() {
  const settings = useSettings();
  return <div className="settings-content">
    <Row title="Notifications"><Notifications on={settings.notify} /></Row>
    <Row title="Vim keys in the message box"><div className="setting-explanation"><Toggle label="Vim keys in the message box" checked={settings.vim} surface={WRITE_SURFACE.settingsVim} onChange={(vim) => updateSettings({ vim })} /><span>Desktop only. Esc goes to normal mode.</span></div></Row>
  </div>;
}
