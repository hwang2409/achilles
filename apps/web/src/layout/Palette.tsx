import { useEffect, useRef, useState } from "react";
import { Icon } from "./Icon";
import { commands, type Destination } from "./destinations";
import type { OpenDestination } from "./RouteLink";
import { catalogRows, OTHER_PROJECT, type CatalogRow, type ChatCatalogOwner } from "../chat/chatCatalogOwner";
import { rowDestination, useChatCatalog } from "../chat/ChatTree";
import { pageRows, type ApiPage, type PageRow } from "../pages/pageCatalogOwner";
import { pageRowDestination } from "../pages/PageTree";

/** A command that runs here instead of opening a destination. */
export type PaletteAction = { title: string; meta: string; run: () => void };
type Option = { item: Destination; row?: CatalogRow; page?: PageRow; action?: PaletteAction };
const SEARCH_DELAY_MS = 150;

type PageSearch = (query: string, signal: AbortSignal) => Promise<ApiPage[]>;

// pages come from the same row model as the sidebar: the loaded pages first, then the server's title search adds the rest
export function Palette({ close, open, catalog, pages, findPages, actions = [] }: { close: () => void; open: OpenDestination; catalog: ChatCatalogOwner; pages: PageRow[]; findPages: PageSearch; actions?: PaletteAction[] }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const [note, setNote] = useState("");
  const [found, setFound] = useState<{ term: string; pages: ApiPage[]; failed: boolean } | null>(null);
  const { list, search, scopes } = useChatCatalog(catalog);
  const term = query.trim().toLowerCase();
  // chats come from the same row model as the sidebar: recent rows, or the server's title search
  const searching = Boolean(term) && (search.query !== term || search.phase === "loading" || found?.term !== term);
  const chats: Option[] = catalogRows(term ? search.query === term ? search.chats : [] : list.chats, scopes)
    .slice(0, term ? 8 : 5).map((row) => ({ item: rowDestination(row), row }));
  const local = (items: Destination[]): Option[] => items.filter(({ title }) => title.toLowerCase().includes(term)).map((item) => ({ item }));
  const loaded = pages.filter((page) => page.title.toLowerCase().includes(term));
  const extra = term && found?.term === term ? pageRows(found.pages, list.chats).filter((page) => !loaded.some(({ id }) => id === page.id)) : [];
  const pageOptions: Option[] = [...loaded, ...extra].slice(0, term ? 4 : 3).map((page) => ({ item: pageRowDestination(page), page }));
  const actionOptions: Option[] = actions.filter(({ title }) => title.toLowerCase().includes(term))
    .map((action) => ({ item: { path: `action:${action.title}`, title: action.title, kind: "command" }, action }));
  const matches = [...pageOptions, ...chats, ...local(commands), ...actionOptions];
  const selected = matches[index];
  const optionId = (i: number) => `palette-result-${i}`;
  useEffect(() => { dialog.current?.showModal(); }, []);
  useEffect(() => {
    const timer = setTimeout(() => catalog.search(term), term ? SEARCH_DELAY_MS : 0);
    return () => clearTimeout(timer);
  }, [catalog, term]);
  useEffect(() => {
    if (!term) return;
    // latest query wins: a newer term aborts this read, and a result is kept only with the term it answers
    const controller = new AbortController();
    const timer = setTimeout(() => findPages(term, controller.signal).then(
      (result) => setFound({ term, pages: result, failed: false }),
      () => { if (!controller.signal.aborted) setFound({ term, pages: [], failed: true }); }), SEARCH_DELAY_MS);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [findPages, term]);
  const choose = (option: Option) => option.action ? option.action.run() : option.row && !option.row.usable ? setNote(OTHER_PROJECT) : open(option.item);

  return <dialog ref={dialog} className="pal" aria-label="Command palette" onCancel={(event) => {
    event.preventDefault();
    close();
  }} onClick={(event) => { if (event.target === event.currentTarget) close(); }}>
    <div className="palette-body">
      <label className="q"><Icon name="search" />
        <input autoFocus aria-label="Go to chat, page, or command" role="combobox" aria-autocomplete="list"
          aria-expanded="true" aria-controls="palette-results" aria-activedescendant={selected && optionId(index)}
          placeholder="Go to chat, page, or command…" value={query} onChange={(event) => {
            setQuery(event.target.value);
            setIndex(0);
            setNote("");
          }} onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || !matches.length) return;
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              const next = (index + (event.key === "ArrowDown" ? 1 : matches.length - 1)) % matches.length;
              setIndex(next);
              setNote("");
              document.getElementById(optionId(next))?.scrollIntoView({ block: "nearest" });
            } else if (event.key === "Enter" && selected) {
              event.preventDefault();
              choose(selected);
            }
          }} />
      </label>
      <ul className="list" id="palette-results" role="listbox" aria-label="Destinations">
        {matches.map((option, i) => {
          const { item, row, page, action } = option;
          const start = term ? item.title.toLowerCase().indexOf(term) : -1;
          return <li className="r" id={optionId(i)} role="option" aria-selected={i === index} aria-disabled={row && !row.usable ? true : undefined}
            aria-label={row?.twin && row.twin !== row.meta ? `${row.title} ${row.meta} (${row.twin})` : undefined}
            key={item.path} onClick={() => choose(option)}>
            <Icon small name={item.kind === "page" ? "file" : item.kind === "chat" ? "chat" : "cmd"} />
            <span className="t">{start >= 0 ? <>{item.title.slice(0, start)}<strong>{item.title.slice(start, start + term.length)}</strong>{item.title.slice(start + term.length)}</> : item.title}</span>
            <span className="m">{action?.meta ?? row?.meta ?? page?.meta ?? item.kind}</span>
          </li>;
        })}
      </ul>
      {note ? <p className="no-results" role="status">{note}</p>
        : searching ? <p className="no-results" role="status">Searching…</p>
          : term && search.phase === "error" ? <p className="no-results" role="alert">Could not search chats</p>
          : term && found?.failed ? <p className="no-results" role="alert">Could not search pages</p>
            : !matches.length && <p className="no-results" role="status">No matches</p>}
      <div className="ft"><span><kbd>↑↓</kbd>move</span><span><kbd>↵</kbd>open</span><span><kbd>esc</kbd>close</span></div>
    </div>
  </dialog>;
}
