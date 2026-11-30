import { useRef, type HTMLAttributes, type KeyboardEvent, type MouseEvent, type ReactNode, type RefObject } from "react";
import { surfaceHref } from "./routes";
import "./tabs.css";

// two controls that look alike and mean different things:
// - Tabs switch the view. Each tab is a link, so the address holds the view and a reload keeps it; Tab moves between them.
// - Segmented picks one option. It is a radio group: one stop in the Tab order, arrow keys move and choose.

export type TabItem = { path: string; label: ReactNode; current: boolean };

// a tab click moves the address in place: the page stays loaded, Back returns, and the popstate it sends lets the router and the
// module follow the address. a modified or middle click still opens the link as a link does
// `from` is the tab that had focus when Back or Forward claimed the switch; a tab click claims with no `from`
let refocus: { path: string; from: Element | null } | null = null;
let switching = false;
function switchTab(event: MouseEvent<HTMLAnchorElement>, path: string) {
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
  event.preventDefault();
  if (path === location.pathname) return;
  history.pushState(null, "", surfaceHref(path));
  refocus = { path, from: null };
  switching = true;
  try { dispatchEvent(new PopStateEvent("popstate")); } finally { switching = false; }
}

// a switch no tab claimed ends at the next Back, Forward or switch, so a later visit never takes focus. Back or Forward with
// focus on a tab claims the new address for that tab's set, so focus follows to its new current tab
addEventListener("popstate", () => {
  if (switching) return;
  const from = document.activeElement;
  refocus = from instanceof HTMLAnchorElement && from.closest(".ui-tabs") ? { path: location.pathname, from } : null;
});

// a module whose whole view remounts on the switch gets focus back on the new current tab, never on <body>
const keepFocus = (node: HTMLAnchorElement | null, path: string) => {
  if (!node || refocus?.path !== path || location.pathname !== path) return;
  const { from } = refocus;
  refocus = null;
  const active = document.activeElement;
  if (!active || active === document.body || (active === from && from.closest(".ui-tabs") === node.closest(".ui-tabs"))) node.focus();
};

// `navigate` replaces the in-place switch for a module that pushes the address itself.
// `currentRef` lets a module put focus back on the current tab after Back or Forward
export function Tabs({ label, tabs, navigate = switchTab, currentRef, className }: {
  label: string; tabs: TabItem[]; navigate?: (event: MouseEvent<HTMLAnchorElement>, path: string) => void; currentRef?: RefObject<HTMLAnchorElement | null>; className?: string;
}) {
  return <nav className={className ? `ui-tabs ${className}` : "ui-tabs"} aria-label={label}>
    {tabs.map((tab) => <a key={tab.path} href={surfaceHref(tab.path)} aria-current={tab.current ? "page" : undefined}
      ref={(node) => { if (tab.current && currentRef) currentRef.current = node; if (tab.current) keepFocus(node, tab.path); }}
      onClick={(event) => navigate(event, tab.path)}>{tab.label}</a>)}
  </nav>;
}

export type SegmentedOption<T> = { value: T; label: ReactNode; title?: string };

const STEP: Record<string, number> = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };

export function Segmented<T extends string | number>({ label, value, options, onChange, disabled, className, ...rest }: {
  label: string; value: T | null; options: SegmentedOption<T>[]; onChange(value: T): void; disabled?: boolean; className?: string;
} & Omit<HTMLAttributes<HTMLDivElement>, "onChange" | "role" | "aria-label" | "className">) {
  const buttons = useRef<Array<HTMLButtonElement | null>>([]);
  const checked = options.findIndex((option) => option.value === value);
  const onKeyDown = (event: KeyboardEvent, index: number) => {
    const last = options.length - 1;
    const next = event.key === "Home" ? 0 : event.key === "End" ? last
      : event.key in STEP ? (index + STEP[event.key]! + options.length) % options.length : null;
    if (next === null) return;
    event.preventDefault();
    buttons.current[next]?.focus();
    if (next !== checked) onChange(options[next]!.value);
  };
  return <div {...rest} role="radiogroup" aria-label={label} className={className ? `ui-segmented ${className}` : "ui-segmented"}>
    {options.map((option, index) => <button key={option.value} ref={(node) => { buttons.current[index] = node; }} type="button" role="radio"
      aria-checked={index === checked} tabIndex={index === (checked < 0 ? 0 : checked) ? 0 : -1} disabled={disabled} title={option.title}
      onKeyDown={(event) => onKeyDown(event, index)} onClick={() => { if (index !== checked) onChange(option.value); }}>{option.label}</button>)}
  </div>;
}
