import { useLayoutEffect, useRef, type MutableRefObject } from "react";
import { history } from "@codemirror/commands";
import { Compartment, EditorState } from "@codemirror/state";
import { drawSelection, EditorView } from "@codemirror/view";
import { getCM, Vim, vim } from "@replit/codemirror-vim";
import { enterAction } from "./composer-machine";
import type { ComposerKeys } from "./Composer";

export type VimMode = "insert" | "normal" | "visual";
const modeOf = (view: EditorView): VimMode => {
  const state = getCM(view)?.state.vim;
  return state?.visualMode ? "visual" : state?.insertMode ? "insert" : "normal";
};
const swallow = (event: KeyboardEvent) => { event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation(); };

/**
 * The message box with vim keys (CodeMirror). It starts in insert mode; Escape goes to normal mode, and Escape in normal
 * mode leaves the box. Enter follows `keys` as in the plain box. codemirror-vim owns every other key, except ":" (the
 * ex line is off here) and Command shortcuts, which belong to the app and the browser.
 */
export function VimField({ value, label, describedBy, readOnly, keys, onEdit, onSubmit, onMode, handle }: {
  value: string; label: string; describedBy: string; readOnly: boolean; keys: ComposerKeys;
  onEdit: (text: string) => void; onSubmit: () => void; onMode: (mode: VimMode, note?: string) => void;
  handle: MutableRefObject<{ focus(): void } | null>;
}) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const editable = useRef(new Compartment()).current;
  const latest = useRef({ onEdit, onSubmit, onMode, keys, readOnly });
  latest.current = { onEdit, onSubmit, onMode, keys, readOnly };
  const initial = useRef(value).current;

  useLayoutEffect(() => {
    if (!host.current) return;
    const editor = new EditorView({
      parent: host.current,
      state: EditorState.create({
        doc: initial,
        extensions: [
          vim(), history(), drawSelection(), EditorView.lineWrapping, editable.of(EditorState.readOnly.of(latest.current.readOnly)),
          EditorView.contentAttributes.of({ "aria-label": label, "aria-describedby": describedBy, "aria-multiline": "true" }),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) latest.current.onEdit(update.state.doc.toString());
            latest.current.onMode(modeOf(update.view));
          }),
        ],
      }),
    });
    view.current = editor;
    handle.current = { focus: () => editor.focus() };
    const cm = getCM(editor);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      const { keys: { enterSends }, readOnly: held } = latest.current;
      // a read-only box takes no edit key: vim commands edit through dispatch, which read-only does not stop
      if (held) { if (event.key !== "Tab" && !event.metaKey) swallow(event); return; }
      const mode = modeOf(editor);
      const composing = event.isComposing || event.keyCode === 229;
      if (event.key === "Enter" && !composing) {
        const sends = enterSends
          ? !event.metaKey && !event.ctrlKey && enterAction({ key: event.key, shiftKey: event.shiftKey, isComposing: composing, keyCode: event.keyCode, mode }) === "submit"
          : event.metaKey || event.ctrlKey;
        if (sends) { swallow(event); latest.current.onSubmit(); return; }
        if (mode === "insert") {
          swallow(event);
          const { from, to } = editor.state.selection.main;
          editor.dispatch({ changes: { from, to, insert: "\n" }, selection: { anchor: from + 1 } });
          return;
        }
      }
      if (composing) return;
      if (event.key === "Escape" && mode === "normal") { swallow(event); editor.contentDOM.blur(); return; }
      if (mode !== "insert" && event.key === ":") {
        swallow(event);
        latest.current.onMode(mode, "ex commands are off here");
        clearTimeout(timer);
        timer = setTimeout(() => latest.current.onMode(modeOf(editor)), 3000);
        return;
      }
      queueMicrotask(() => latest.current.onMode(modeOf(editor)));
    };
    host.current.addEventListener("keydown", onKeyDown, true);
    if (cm) Vim.handleKey(cm, "i", "user");
    const node = host.current;
    return () => {
      clearTimeout(timer);
      node.removeEventListener("keydown", onKeyDown, true);
      handle.current = null;
      editor.destroy();
      view.current = null;
    };
  }, [label, describedBy]);

  // a send, an edit of a failed row, or another tab changed the draft: the editor follows it
  useLayoutEffect(() => {
    const editor = view.current;
    if (!editor) return;
    const draft = editor.state.toText(value);
    if (draft.eq(editor.state.doc)) return;
    editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: draft }, selection: { anchor: draft.length } });
  }, [value]);
  useLayoutEffect(() => {
    const editor = view.current;
    if (!editor) return;
    editor.dispatch({ effects: editable.reconfigure(EditorState.readOnly.of(readOnly)) });
    // vim refuses insert mode in a read-only editor: a box that becomes writable starts in insert mode, as a new one does
    const cm = getCM(editor);
    if (!readOnly && cm && modeOf(editor) === "normal") { Vim.handleKey(cm, "i", "user"); latest.current.onMode(modeOf(editor)); }
  }, [readOnly]);

  return <div className="comp-vim" data-empty={!value || undefined} data-placeholder={label} ref={host} />;
}
