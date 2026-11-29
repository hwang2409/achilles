import { useRef, type HTMLAttributes, type KeyboardEvent, type MouseEvent, type ReactNode, type Ref } from "react";
import { surfaceHref } from "./routes";
import "./tabs.css";

// two controls that look alike and mean different things:
// - Tabs switch the view. Each tab is a link, so the address holds the view and a reload keeps it; Tab moves between them.
// - Segmented picks one option. It is a radio group: one stop in the Tab order, arrow keys move and choose.

export type TabItem = { path: string; label: ReactNode; current: boolean };

// `navigate` takes over a plain click (the module pushes the address itself); without it the link loads the page.
// `currentRef` lets a module put focus back on the current tab after the address changes
export function Tabs({ label, tabs, navigate, currentRef, className }: {
  label: string; tabs: TabItem[]; navigate?: (event: MouseEvent<HTMLAnchorElement>, path: string) => void; currentRef?: Ref<HTMLAnchorElement>; className?: string;
}) {
  return <nav className={className ? `ui-tabs ${className}` : "ui-tabs"} aria-label={label}>
    {tabs.map((tab) => <a key={tab.path} ref={tab.current ? currentRef : undefined} href={surfaceHref(tab.path)} aria-current={tab.current ? "page" : undefined}
      onClick={navigate && ((event) => navigate(event, tab.path))}>{tab.label}</a>)}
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
