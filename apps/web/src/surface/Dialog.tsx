import { useId, useLayoutEffect, useRef, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { firstFocusable, wrapTab } from "../keyboard";
import "./dialog.css";

type Opener = RefObject<HTMLElement | null> | HTMLElement | null;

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
  // true while this component wants the modal shown; a close the owner did not ask for (chromium's close watcher closes the
  // modal on a repeated Esc that is no longer cancelable) is undone while locked, or passed to the owner
  const held = useRef(false);
  useLayoutEffect(() => {
    const node = dialog.current;
    if (!node || !open) return;
    const back = returnPath(opener);
    if (!node.open) node.showModal();
    held.current = true;
    return () => {
      held.current = false;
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
    // React carries cancel up the component tree, through portals too: Esc in a review opened over this dialog closes only the review
    onCancel={(event) => { event.preventDefault(); event.stopPropagation(); onEscape(); }}
    onClose={() => {
      const node = dialog.current;
      if (!node || node.open || !held.current || unmounting.current) return;
      if (closeDisabled) node.showModal();
      else onClose();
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
