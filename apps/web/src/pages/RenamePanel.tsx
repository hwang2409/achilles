import { useState, type FormEvent } from "react";
import { Button } from "../layout/Button";
import { PagePanel, PanelNote, useWrite } from "./PagePanel";

const TITLE_MAX = 200; // the server's cap on page and chat titles

/** A new title for a page or a chat: a blank or unchanged title is not sent. `save` throws the reason it failed. */
export function RenamePanel({ noun, title: current, save, close }: {
  noun: "page" | "chat"; title: string; save: (title: string) => Promise<unknown>; close: () => void;
}) {
  const [title, setTitle] = useState(current);
  const write = useWrite();
  const next = title.trim();
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!next) return;
    if (next === current) return close();
    void write.run(() => save(next)).then((done) => { if (done) close(); });
  };
  return <PagePanel title={`Rename ${noun}`} close={close}>
    <form className="rename" onSubmit={submit}>
      <input data-autofocus aria-label={`${noun === "page" ? "Page" : "Chat"} title`} maxLength={TITLE_MAX} value={title} onChange={(event) => setTitle(event.target.value)}
        onFocus={(event) => event.currentTarget.select()} />
      <div className="panel-actions">
        <PanelNote note={write.error ? { text: write.error, error: true } : !next ? { text: `A ${noun} needs a title.`, error: false } : null} />
        <Button className="btn" onClick={close}>Cancel</Button>
        <Button type="submit" className="btn primary" aria-disabled={write.pending || !next || undefined}>{write.pending ? "Renaming…" : "Rename"}</Button>
      </div>
    </form>
  </PagePanel>;
}
