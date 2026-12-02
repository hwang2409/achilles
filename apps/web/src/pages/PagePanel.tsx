import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode, type Ref } from "react";
import { Button } from "../layout/Button";
import { Icon } from "../layout/Icon";
import "./panel.css";

/**
 * One page action's modal panel: a native `<dialog>` (focus stays inside, Esc cancels) with a title and Close.
 * The owner unmounts it to close and returns focus. Focus starts on the `data-autofocus` control, else the first one.
 */
export function PagePanel({ title, close, onEscape = close, wide, onKeyDown, children }: {
  title: string; close: () => void; onEscape?: () => void; wide?: boolean; onKeyDown?: (event: KeyboardEvent<HTMLDialogElement>) => void; children: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const node = dialog.current;
    if (!node) return;
    if (!node.open) node.showModal();
    node.querySelector<HTMLElement>("[data-autofocus]")?.focus();
    // close before the node leaves, so the page is not left inert
    return () => node.close();
  }, []);
  return <dialog ref={dialog} className="panel" data-wide={wide || undefined} aria-labelledby={titleId} onKeyDown={onKeyDown}
    onCancel={(event) => { event.preventDefault(); onEscape(); }}>
    <header className="panel-bar">
      <h2 id={titleId}>{title}</h2>
      <Button className="ib" aria-label="Close" title="Close (Esc)" onClick={close}><Icon small name="x" /></Button>
    </header>
    <div className="panel-body">{children}</div>
  </dialog>;
}

/** A panel's status line: errors are alerts, the rest polite status. Empty text keeps the live region mounted. */
export function PanelNote({ note, ref }: { note: { text: string; error: boolean } | null; ref?: Ref<HTMLParagraphElement> }) {
  return <p ref={ref} tabIndex={-1} className="panel-note" data-error={note?.error || undefined} role={note?.error ? "alert" : "status"}>{note?.text}</p>;
}

/** One write that keeps its panel open with the server's reason when it fails. */
export function useWrite() {
  const [state, setState] = useState<{ pending: boolean; error: string | null }>({ pending: false, error: null });
  return {
    ...state,
    async run(write: () => Promise<unknown>) {
      if (state.pending) return false;
      setState({ pending: true, error: null });
      try {
        await write();
        setState({ pending: false, error: null });
        return true;
      } catch (error) {
        setState({ pending: false, error: error instanceof Error ? error.message : String(error) });
        return false;
      }
    },
  };
}
