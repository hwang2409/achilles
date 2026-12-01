import type { KeyboardEvent, ReactNode } from "react";
import { flushSync } from "react-dom";
import { focusFirstVisible } from "./focus";
import { Button } from "./Button";
import { Icon } from "./Icon";
import type { Destination } from "./destinations";
import type { OpenDestination } from "./RouteLink";

export function ViewHeader({ title, detail, children }: { title?: string; detail?: string; children?: ReactNode }) {
  return <header className="vh">
    <div className="history">
      <Button className="ib" aria-label="Go back" onClick={() => history.back()}><Icon small name="left" /></Button>
      <Button className="ib" aria-label="Go forward" onClick={() => history.forward()}><Icon small name="right" /></Button>
    </div>
    {title && <h1>{title}</h1>}
    {(detail || children) && <div className="view-detail">{detail && <span>{detail}</span>}{children}</div>}
  </header>;
}

// a chat or page tab's actions. rendered twice (view header on desktop, mobile bar on narrow); CSS shows exactly one, so ids differ.
// `children` are the tab's own actions, listed before the actions every tab has.
// a menu's arrow keys move between its items (and wrap); Home and End go to the first and last
function moveFocus(event: KeyboardEvent<HTMLElement>) {
  const items = [...event.currentTarget.querySelectorAll<HTMLElement>("button")];
  const at = items.indexOf(document.activeElement as HTMLElement);
  const next = ({ ArrowDown: at + 1, ArrowUp: Math.max(at, 0) - 1, Home: 0, End: -1 } as Record<string, number>)[event.key];
  if (next === undefined) return;
  event.preventDefault();
  items.at(next % items.length)?.focus();
}
// an opened menu focuses its first item, so the arrow keys work at once
const focusOnOpen = (menu: HTMLElement | null) => {
  const opened = (event: Event) => { if ((event as ToggleEvent).newState === "open") menu?.querySelector("button")?.focus(); };
  menu?.addEventListener("toggle", opened);
  return () => menu?.removeEventListener("toggle", opened);
};

export function TabMenu({ id, item, close, children }: { id: string; item: Destination; close: OpenDestination; children?: ReactNode }) {
  return <>
    <Button className="ib" popoverTarget={id} aria-label={`More ${item.kind} actions`} title={`More ${item.kind} actions`}><Icon small name="more" /></Button>
    <div ref={focusOnOpen} onKeyDown={moveFocus} className="menu" id={id} popover="auto" aria-label={`${item.kind === "page" ? "Page" : "Chat"} actions`}>
      {children}
      <Button className="row" onClick={() => {
        void navigator.clipboard?.writeText(location.href);
        document.getElementById(id)?.hidePopover();
      }}>Copy link</Button>
      <Button className="row" onClick={() => {
        document.getElementById(id)?.hidePopover();
        flushSync(() => close(item));
        focusFirstVisible([...document.querySelectorAll('.tabs [aria-current="page"], .tabs .add, .mobile-bar [aria-controls="workspace-sidebar"]')]);
      }}>Close tab</Button>
    </div>
  </>;
}
