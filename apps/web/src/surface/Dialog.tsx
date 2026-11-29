import { useId, useLayoutEffect, useRef, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { firstFocusable, wrapTab } from "../keyboard";
import "./dialog.css";

type Opener = RefObject<HTMLElement | null> | HTMLElement | null;

// the shown Dialogs, bottom first: the order they called showModal(), so the last one is on top
type Held = { node: HTMLDialogElement; locked: RefObject<boolean | undefined> };
const held: Held[] = [];
let reshowing = false;
// only the top modal draws the scrim: each <dialog> paints its own ::backdrop, so stacked modals would darken the page twice
function restack() {
  held.forEach(({ node }, at) => node.toggleAttribute("data-covered", at < held.length - 1));
}

// chromium's close watcher can close a modal (a repeated Esc that is no longer cancelable) and every modal in its group with
// it. a locked dialog (a review in flight) must stay, and so must every dialog under it, or its owner unmounts it. so when a
// shown dialog closes on its own while it or one above it is locked, show it and the ones above again, in order, so the locked
// review stays on top. the again-shown modals do not replay the mouse-open motion: it is a keyboard action
function reshow(from: number) {
  reshowing = true;
  try {
    for (const { node } of held.slice(from)) {
      const motion = node.getAttribute("data-motion");
      node.removeAttribute("data-motion");
      if (node.open) node.close();
      node.showModal();
      // the style is computed without the motion before it comes back, so neither @starting-style nor a transition runs
      void getComputedStyle(node).opacity;
      if (motion !== null) node.setAttribute("data-motion", motion);
    }
  } finally {
    reshowing = false;
  }
}

const element = (opener: Opener | undefined) => opener && "current" in opener ? opener.current : opener ?? null;

// where focus goes when the dialog closes: the opener (a ref is read again at close), or, when the opener left the page
// while the dialog was open, the control that sat next to it, then the first control of its nearest remaining container
function returnPath(opener: Opener | undefined) {
  const first = element(opener);
  if (!first) return null;
  const near = [first.nextElementSibling, first.previousElementSibling].filter((node): node is HTMLElement => node instanceof HTMLElement);
  const around: HTMLElement[] = [];
  for (let node = first.parentElement; node && node !== document.body; node = node.parentElement) around.push(node);
  return () => {
    const target = [element(opener), first, ...near].find((node) => node?.isConnected && node.matches(":not(:disabled)"))
      ?? around.filter((node) => node.isConnected).map(firstFocusable).find(Boolean);
    target?.focus();
  };
}

// the one modal: a native <dialog> opened with showModal() (focus trap, Esc, top layer), one title bar
// (title left, actions, close right), the token scrim, Esc and scrim click close, and focus back to the opener.
// `opener` is optional: a parent that already returns focus (the shell's layer stack) leaves it out.
// `titleRef` lets an owner move focus to the title when the focused control inside goes away. the title has no tabindex
// of its own: showModal() focuses the first focusable node, and a tabindex=-1 title would take focus from the first control.
// `motion` is for mouse-opened dialogs; the palette and the shortcuts sheet open from the keyboard, so they pass false.
export function Dialog({ open = true, title, label, describedBy, actions, onClose, onEscape = onClose, closeDisabled, opener, titleRef, motion = true, className, onKeyDown, children, ...data }: {
  open?: boolean; title: ReactNode; label?: string; describedBy?: string; actions?: ReactNode; onClose(): void; onEscape?(): void; closeDisabled?: boolean;
  opener?: Opener; titleRef?: RefObject<HTMLElement | null>; motion?: boolean; className?: string; onKeyDown?(event: KeyboardEvent<HTMLDialogElement>): void; children: ReactNode;
  [attribute: `data-${string}`]: string | undefined;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const pressed = useRef(false);
  const titleId = useId();
  // a touch screen has no Esc key: the close control reads "Close" everywhere and shows the esc hint only with a fine pointer
  const fine = window.matchMedia("(pointer: fine)").matches;
  // declared before the open effect, so on unmount its cleanup runs first
  const unmounting = useRef(false);
  useLayoutEffect(() => () => { unmounting.current = true; }, []);
  const locked = useRef(closeDisabled);
  locked.current = closeDisabled;
  // in `held` while this component wants the modal shown; a close the owner did not ask for is undone while locked (reshow),
  // or passed to the owner once
  const self = useRef<Held | null>(null);
  useLayoutEffect(() => {
    const node = dialog.current;
    if (!node || !open) return;
    const back = returnPath(opener);
    if (!node.open) node.showModal();
    const entry = { node, locked };
    held.push(entry);
    restack();
    self.current = entry;
    return () => {
      if (held.includes(entry)) held.splice(held.indexOf(entry), 1);
      restack();
      // a still-open modal keeps the page inert, so close it before focus moves back. a shell-owned dialog (no opener) that
      // unmounts is only removed: close() there makes chromium restore focus to the field in a state that drops typed text
      if (node.open && (back || !unmounting.current)) node.close();
      back?.();
    };
  }, [open]);
  return <dialog
    ref={dialog}
    className={className ? `dialog ${className}` : "dialog"}
    data-motion={motion || undefined}
    aria-labelledby={label ? undefined : titleId}
    aria-label={label}
    aria-describedby={describedBy}
    {...data}
    // React carries cancel up the component tree, through portals too: Esc in a review opened over this dialog closes only the review.
    // a cancel that is not cancelable is chromium about to close this dialog (and its close-watcher group) natively: the
    // close handler below answers that one, so the owner hears of it once, or a locked review stays
    onCancel={(event) => { event.preventDefault(); event.stopPropagation(); if (event.cancelable) onEscape(); }}
    onClose={() => {
      const node = dialog.current;
      const entry = self.current;
      if (!node || node.open || !entry || !held.includes(entry) || reshowing) return;
      const at = held.indexOf(entry);
      if (held.slice(at).some((shown) => shown.locked.current)) reshow(at);
      else {
        held.splice(at, 1);
        restack();
        onClose();
      }
    }}
    // the scrim is the dialog box itself: close only when the press started and ended there, so a text drag that ends
    // outside stays open, and a press from the scrim that ends on content (its click targets the dialog too) does as well
    onPointerDown={(event) => { pressed.current = event.target === dialog.current; }}
    onPointerUp={(event) => { if (event.target !== dialog.current) pressed.current = false; }}
    onClick={(event) => { if (event.target === dialog.current && pressed.current && !closeDisabled) onClose(); pressed.current = false; }}
    onKeyDown={(event) => { onKeyDown?.(event); if (!event.defaultPrevented) wrapTab(event, event.currentTarget); }}
  >
    <header className="dialog-bar">
      {label ? <div ref={titleRef as RefObject<HTMLDivElement>} className="dialog-title">{title}</div>
        : <h2 ref={titleRef as RefObject<HTMLHeadingElement>} id={titleId} className="dialog-title">{title}</h2>}
      {actions && <div className="dialog-actions">{actions}</div>}
      <button type="button" className="dialog-close" disabled={closeDisabled} onClick={onClose}>Close{fine && <kbd aria-hidden="true">esc</kbd>}</button>
    </header>
    <div className="dialog-body">{children}</div>
  </dialog>;
}
