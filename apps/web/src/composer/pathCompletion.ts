import type { PathCompletionEntry, PathCompletionResult } from "@fulcrum/zeta";

export type CompletePaths = (before: string, signal: AbortSignal) => Promise<PathCompletionResult>;
export const PATH_DEBOUNCE_MS = 120;

// The same token rule as Zeta: @ at a word start, with a quoted or bare path up to the cursor.
export function pathTokenStart(before: string): number | null {
  const match = /(?<!\S)@(?:"([^"\n]*)|(\S*))$/.exec(before);
  return match ? match.index + 1 + (match[1] === undefined ? 0 : 1) : null;
}

type List = { before: string; entries: readonly PathCompletionEntry[]; truncated: boolean; active: number };

/** Only a user edit or caret move calls update. A remote edit, send, or unmount closes the list. */
export function createPathCompletion(complete: CompletePaths, publish: (list: List | null) => void) {
  let list: List | null = null;
  let last: string | null = null;
  let dismissed: string | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: AbortController | undefined;
  const show = (next: List | null) => { if (list !== next) { list = next; publish(next); } };
  const stop = () => { clearTimeout(timer); pending?.abort(); pending = undefined; };
  function close() { stop(); last = null; show(null); }
  function update(before: string | null) {
    if (before === last) return;
    last = before;
    stop();
    if (before !== dismissed) dismissed = null;
    const from = before === null || dismissed !== null ? null : pathTokenStart(before);
    if (before === null || from === null) { show(null); return; }
    if (list && pathTokenStart(list.before) === from) {
      const kept = list.entries.filter((entry) => entry.text.replace(/^"/, "").startsWith(before.slice(from)));
      show(kept.length ? { ...list, entries: kept, active: Math.max(0, kept.indexOf(list.entries[list.active])) } : null);
    } else show(null);
    const controller = pending = new AbortController();
    timer = setTimeout(() => {
      complete(before, controller.signal).then(
        (result) => {
          // zero entries still opens the list, so "no matching paths" shows that zeta looked
          if (!controller.signal.aborted) show(result.kind === "entries" ? { before, entries: result.entries, truncated: result.truncated, active: 0 } : null);
        },
        () => { if (!controller.signal.aborted) show(null); },
      );
    }, PATH_DEBOUNCE_MS);
  }
  return {
    update, close,
    dismiss(before: string | null) { dismissed = before; close(); },
    move(step: -1 | 1) {
      if (!list) return;
      const count = list.entries.length;
      show({ ...list, active: (list.active + step + count) % count });
    },
    choose(text: string, cursor: number, index = list?.active ?? -1) {
      const entry = list?.entries[index];
      if (!list || !entry) return;
      const start = list.before.length + entry.startPosition;
      if (pathTokenStart(text.slice(0, cursor)) !== start) { close(); return; }
      const value = text.slice(0, start) + entry.text + text.slice(cursor);
      const caret = start + entry.text.length;
      if (entry.kind === "file") { dismissed = value.slice(0, caret); close(); }
      else update(value.slice(0, caret));
      return { value, caret };
    },
  };
}
