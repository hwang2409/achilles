import { useLayoutEffect, useRef } from "react";

// focus the first connected element that is laid out (not display:none); hidden responsive controls are skipped.
export function focusFirstVisible(elements: (Element | null | undefined)[]) {
  elements.find((element): element is HTMLElement => element instanceof HTMLElement && element.isConnected && element.getClientRects().length > 0)?.focus();
}

/** A paged list's "Show more": once the load ends, focus moves to the first row it added, since the button may go away. */
export function useShowMore(rows: number, state: "idle" | "loading" | "error", more: () => void) {
  const list = useRef<HTMLUListElement>(null);
  const from = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (from.current === null || state === "loading") return;
    if (state === "idle") list.current?.children[Math.min(from.current, rows - 1)]?.querySelector<HTMLElement>("a, button")?.focus();
    from.current = null;
  }, [state]);
  return { list, more: () => { from.current = rows; more(); } };
}
