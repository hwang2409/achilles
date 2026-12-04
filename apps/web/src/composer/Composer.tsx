import type { EditorView } from "@codemirror/view";
import { useEffect, useId, useImperativeHandle, useLayoutEffect, useRef, useState, type ChangeEvent, type ClipboardEvent, type DragEvent, type KeyboardEvent, type Ref } from "react";
import { Button } from "../layout/Button";
import { Icon } from "../layout/Icon";
import { isApprovalMode, type ApprovalMode } from "../zeta/connection";
import { composerStatus, enterAction, inFlight, MAYBE_SENT_HINT, MAYBE_SENT_LABEL, shownQueue, submitAction, type ComposerModel, type QueuedMessage } from "./composer-machine";
import type { ComposerDelivery } from "./composerDelivery";
import type { completionSource } from "./completionSource";
import { pastedFiles } from "./images";
import { usePathList, useSlashMenu } from "./menus";
import { VimField, type VimMode } from "./VimField";
import "./composer.css";

export type ComposerHandle = { rememberSelection(): void };
export type ComposerApproval = { mode: ApprovalMode | null; label: string; unavailable: string | null; change?: (mode: ApprovalMode) => void };
export type ComposerSlot = { delivery: ComposerDelivery; completions: ReturnType<typeof completionSource>; model: ComposerModel };
/** `enterSends`: Enter sends and Shift+Enter is a new line; off, Enter is a new line and Ctrl or Command+Enter sends.
 * `vim`: vim keys in the box (no slash or path lists there; a /command still runs on Enter). */
export type ComposerKeys = { enterSends: boolean; vim: boolean };

/**
 * The chat's one message box. `slot` is null while the chat opens; `reason` says why this tab cannot send now (it shows
 * only while the slot is read-only); `locked`: another tab or app controls the chat, so the draft and images are read-only; `approval` is the confirmed tool access. `note` is output or an error shown above the box until `closeNote`
 * (its close button, Esc, or the next send).
 * Unavailable actions stay visible and explain why. Send is disabled while the chat is read-only.
 */
export function Composer({ slot, draft, reason, locked, approval, note, closeNote = () => {}, keys, label = "Message zeta", autoFocus = false, ref }: {
  slot: ComposerSlot | null; draft: string; reason: string | null; locked: boolean;
  approval?: ComposerApproval;
  note: { text: string; problem?: boolean } | null; closeNote?: () => void; keys: ComposerKeys; label?: string;
  /** focus the box once, when it first takes typing (it is read-only while the chat opens) */
  autoFocus?: boolean; ref?: Ref<ComposerHandle>;
}) {
  const id = useId();
  const field = useRef<HTMLTextAreaElement>(null);
  const files = useRef<HTMLInputElement>(null);
  const typed = useRef<string | null>(null);
  const vimBox = useRef<EditorView>(null);
  const [vimMode, setVimMode] = useState<{ mode: VimMode; note?: string }>({ mode: "insert" });
  const focusBox = () => vimBox.current ? vimBox.current.focus() : field.current?.focus({ preventScroll: true });
  const caret = useRef<number | null>(null);
  const model = slot?.model;
  const delivery = slot?.delivery;
  const value = model?.draft ?? draft;
  useImperativeHandle(ref, () => ({ rememberSelection() {
    const box = field.current;
    const selection = vimBox.current?.state.selection.main;
    const offsets = selection ? [selection.anchor, selection.head] : box && (
      box.selectionDirection === "backward" ? [box.selectionEnd, box.selectionStart] : [box.selectionStart, box.selectionEnd]
    );
    if (!offsets) return;
    const [anchor, head] = offsets;
    // Keep offsets on the chat's history entry, not in its shared draft.
    history.replaceState({ ...history.state, draftSelection: { anchor, head, length: value.length } }, "");
  } }), [value]);
  useLayoutEffect(() => {
    const saved = history.state?.draftSelection;
    if (!saved || saved.length !== value.length) return;
    const { anchor, head } = saved;
    if (![anchor, head].every((at) => Number.isInteger(at) && at >= 0 && at <= value.length)) return;
    if (vimBox.current) vimBox.current.dispatch({ selection: { anchor, head } });
    else field.current?.setSelectionRange(Math.min(anchor, head), Math.max(anchor, head), anchor > head ? "backward" : "forward");
  }, []);
  const edit = (next: string) => { typed.current = next; delivery?.edit(next); };
  // a send or a new command replaces the last command's output
  const submit = () => { closeNote(); void delivery?.submit(); };
  const slash = useSlashMenu(id, value, slot?.completions.slash, edit, submit);
  const paths = usePathList(id, slot?.completions.paths, (next, at) => { caret.current = at; edit(next); });
  useLayoutEffect(() => {
    if (caret.current !== null) field.current?.setSelectionRange(caret.current, caret.current);
    caret.current = null;
    // a send, a clear, or a remote edit changed the draft: a list shown for the old text is stale
    if (value !== typed.current) paths.close();
    // the box grows with its text, up to its max-height (field-sizing is not in every browser yet)
    const box = field.current;
    if (box) { box.style.height = "auto"; box.style.height = `${box.scrollHeight}px`; }
  }, [value]);

  const readOnly = !model || model.state === "read-only";
  const draftReadOnly = !model || locked;
  const running = model?.state === "steerable";
  // once per mount: a later reconnect that makes the box writable again does not take focus from where the user went
  const focused = useRef(false);
  useEffect(() => {
    if (!autoFocus || draftReadOnly || focused.current) return;
    focused.current = true;
    (keys.vim ? vimBox.current : field.current)?.focus();
  }, [autoFocus, draftReadOnly, keys.vim]);
  const action = model ? submitAction(model) : null;
  const queues = Boolean(model && (model.sending || model.queue.length > 0 || (running && model.images.length > 0)));
  const status = model ? composerStatus(model) : { text: "" };
  const why = readOnly ? reason ?? "this chat is opening" : null;
  const sendLabel = queues ? "Queue message" : running ? "Steer the running turn" : "Send message";
  const sendWhy = why ?? (action ? null : "type a message first");
  const shown = why ?? (status.text || (running && approval?.change ? approval.unavailable : null) || (keys.vim ? vimMode.note ?? `vim · ${vimMode.mode}` : ""));

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (slash.onKeyDown(event) || paths.onKeyDown(event)) return;
    const composing = event.nativeEvent.isComposing || event.keyCode === 229;
    // Esc closes the command output first (the box's wrapper does it), then cancels the last queued message
    if (event.key === "Escape" && note) return;
    if (event.key === "Escape" && model && !value && model.queue.length && model.queue.at(-1) !== inFlight(model) && !composing) {
      event.preventDefault();
      delivery?.cancel();
      return;
    }
    const sends = keys.enterSends
      ? !event.metaKey && !event.ctrlKey && enterAction({ key: event.key, shiftKey: event.shiftKey, isComposing: composing, keyCode: event.keyCode, mode: "insert" }) === "submit"
      : event.key === "Enter" && (event.metaKey || event.ctrlKey) && !composing;
    if (!sends) return;
    event.preventDefault();
    submit();
  };
  const addFiles = (list: File[]) => { if (list.length && !draftReadOnly) void delivery?.addImages(list); };
  const onPaste = (event: ClipboardEvent) => { const list = pastedFiles(event.clipboardData); if (list.length) { event.preventDefault(); addFiles(list); } };
  const onDrop = (event: DragEvent) => { const list = [...event.dataTransfer.files]; if (list.length) { event.preventDefault(); addFiles(list); } };
  const onChange = (event: ChangeEvent<HTMLTextAreaElement>) => { slash.typed(event.target.value); edit(event.target.value); paths.sync(event.target); };
  // the stop button goes when the turn ends: focus that was on it goes back to the box, not to the page
  const stopRef = (button: HTMLButtonElement | null) => {
    if (!button) return;
    return () => { if (document.activeElement === button || document.activeElement === document.body) focusBox(); };
  };

  return <div className="comp-wrap" onKeyDown={(event) => {
    if (event.key !== "Escape" || !note || event.defaultPrevented || event.nativeEvent.isComposing) return;
    event.preventDefault();
    closeNote();
    focusBox();
  }}>
    {model && delivery && <Queue model={model} delivery={delivery} focus={focusBox} why={why} />}
    {note && <section className="comp-note" data-problem={note.problem || undefined} aria-label={note.problem ? "Composer error" : "Command output"}>
      <pre role={note.problem ? "alert" : "status"}>{note.text}</pre>
      <Button className="ib" aria-label={note.problem ? "Close error" : "Close command output"} title="Close (Esc)" onClick={() => { closeNote(); focusBox(); }}><Icon small name="x" /></Button>
    </section>}
    <form className="comp" aria-label="Message composer" data-state={model?.state ?? "opening"} aria-busy={model?.sending || model?.stopping || undefined}
      onSubmit={(event) => { event.preventDefault(); focusBox(); submit(); }}
      onPaste={onPaste} onDragOver={(event) => { if (event.dataTransfer.types.includes("Files")) event.preventDefault(); }} onDrop={onDrop}>
      {!keys.vim && (slash.menu || paths.list(() => field.current))}
      {model && model.images.length > 0 && <ul className="comp-images" aria-label="Images to send">
        {model.images.map((image, index) => <li key={`${index}:${image.name}`}>
          <img src={`data:${image.mime_type};base64,${image.data}`} alt={image.name} title={image.name} />
          <Button className="ib" aria-label={`Remove image ${index + 1}: ${image.name}`} title={draftReadOnly ? why ?? undefined : undefined} aria-disabled={draftReadOnly || undefined}
            onClick={() => { if (!draftReadOnly) { delivery?.removeImage(index); focusBox(); } }}><Icon small name="x" /></Button>
        </li>)}
      </ul>}
      {keys.vim ? <VimField value={value} label={label} describedBy={`${id}-status`} readOnly={draftReadOnly} keys={keys} handle={vimBox}
        onEdit={edit} onSubmit={submit} onMode={(mode, note) => setVimMode({ mode, note })} />
      : draftReadOnly ? <textarea ref={field} rows={1} value={value} placeholder={why ? "" : label} aria-label={label} aria-describedby={`${id}-status`} readOnly />
      : <textarea ref={field} rows={1} value={value} placeholder={keys.enterSends ? label : `${label} · ⌘/Ctrl+Enter sends`} aria-label={label} aria-describedby={`${id}-status`} aria-autocomplete="list"
        {...paths.field} {...slash.field}
        onChange={onChange} onKeyDown={onKeyDown}
        // a caret move by key or pointer may open a list; a focus from code does not
        onKeyUp={(event) => { slash.caretMoved(event.key); paths.sync(event.currentTarget); }}
        onMouseUp={(event) => { slash.caretMoved(); paths.sync(event.currentTarget); }}
        onBlur={paths.close} />}
      <div className="comp-meta">
        <span id={`${id}-status`} className="comp-status" data-problem={status.problem && !why || undefined} role={status.problem && !why ? "alert" : "status"}>{shown}<span className="sr-only">{paths.note}</span></span>
        <input ref={files} type="file" accept="image/*" multiple hidden tabIndex={-1} onChange={(event) => { addFiles([...event.target.files ?? []]); event.target.value = ""; }} />
        <Button className="ib" aria-label="Attach images" title={draftReadOnly ? why ?? undefined : "Attach images"} aria-disabled={draftReadOnly || undefined} aria-describedby={why ? `${id}-status` : undefined}
          onClick={() => { if (!draftReadOnly) files.current?.click(); }}><Icon small name="clip" /></Button>
        {running && <Button ref={stopRef} className="ib" aria-label="Stop the running turn" title={model?.stopping ? "Stopping" : "Stop the running turn"} aria-disabled={model?.stopping || undefined}
          onClick={() => void delivery?.stop()}><Icon small name="stop" /></Button>}
        {approval && <>
          {approval.change ? <select className="approval-pill" data-mode={approval.mode ?? undefined} aria-label="Tool access for this chat" value={approval.mode ?? ""}
            disabled={!!approval.unavailable} title={approval.unavailable ?? "Tool access for this chat"}
            aria-describedby={approval.unavailable ? `${id}-approval` : undefined}
            onChange={(event) => { if (isApprovalMode(event.target.value)) approval.change?.(event.target.value); }}>
            {!approval.mode && <option value="">{approval.label}</option>}
            <option value="allow">YOLO</option>
            <option value="ask">Ask</option>
          </select> : <span className="approval-pill" data-mode={approval.mode ?? undefined} title={approval.unavailable ?? undefined}>{approval.label}</span>}
          {approval.unavailable && <span className="sr-only" id={`${id}-approval`}>{approval.unavailable}</span>}
        </>}
        <Button type="submit" className="ib send" aria-label={sendLabel} title={sendWhy ?? sendLabel} disabled={readOnly} aria-disabled={!readOnly && !action || undefined}
          aria-describedby={why ? `${id}-status` : undefined}><Icon small name="up" /></Button>
      </div>
    </form>
  </div>;
}

/** Submitted messages in send order: sending (or next step), queued, and failed rows with their recovery. A row zeta may
 * hold (maybe not sent) has retry and cancel but no edit: retry reuses its delivery id, so zeta keeps one copy. While the
 * chat is read-only (`why`), the actions stay visible and say why they do nothing. */
function Queue({ model, delivery, focus, why }: { model: ComposerModel; delivery: ComposerDelivery; focus: () => void; why: string | null }) {
  const rows = shownQueue(model);
  if (!rows.length) return null;
  const current = inFlight(model);
  return <ol className="comp-queue" aria-label="Submitted messages">
    {rows.map((item) => <QueueRow key={item.id} item={item} sending={item === current} steer={Boolean(model.send?.steer)} delivery={delivery} focus={focus} why={why} />)}
  </ol>;
}

function QueueRow({ item, sending, steer, delivery, focus, why }: {
  item: QueuedMessage; sending: boolean; steer: boolean; delivery: ComposerDelivery; focus: () => void; why: string | null;
}) {
  const held = Boolean(item.failed && item.held);
  const images = item.images?.length ? `${item.images.length} ${item.images.length === 1 ? "image" : "images"}` : "";
  const text = item.text || images;
  const preview = text.length > 40 ? `${text.slice(0, 40)}…` : text;
  const label = held ? MAYBE_SENT_LABEL : item.failed ? (item.tries ?? 1) > 1 ? `not sent · ${item.tries} tries` : "not sent" : sending ? steer ? "next step" : "sending" : "queued";
  const act = (run: () => void) => () => { if (!why) { run(); focus(); } };
  const off = { "aria-disabled": why ? true : undefined, ...(why ? { title: why } : {}) };
  return <li data-failed={item.failed ? "" : undefined}>
    <span className="q-label">{label}</span>
    <span className="q-text" title={text}>{text}{item.text && images && <span className="m"> · {images}</span>}</span>
    {item.failed && <Button className="btn" aria-label={`Retry: ${preview}`} {...off} onClick={act(() => void delivery.retry(item.id))}>Retry</Button>}
    {item.failed && !held && <Button className="btn" aria-label={`Edit: ${preview}`} {...off} onClick={act(() => delivery.restore(item.id))}>Edit</Button>}
    {!sending && <Button className="ib" aria-label={`Cancel message: ${preview}`} title={why ?? "Cancel (Escape in an empty box cancels the last)"} aria-disabled={why ? true : undefined}
      onClick={act(() => delivery.cancel(item.id))}><Icon small name="x" /></Button>}
    {held ? <span className="q-why" role="alert">{MAYBE_SENT_HINT}</span> : item.failed && <span className="q-why" role="alert">{item.failed}</span>}
  </li>;
}
