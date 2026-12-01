import { useEffect, useRef, useState } from "react";
import { Icon } from "./Icon";
import { destinations } from "./destinations";
import type { OpenDestination } from "./RouteLink";

export function Palette({ close, open }: { close: () => void; open: OpenDestination }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const term = query.trim().toLowerCase();
  const matches = destinations.filter(({ title }) => title.toLowerCase().includes(term)).slice(0, 8);
  const selected = matches[index];
  const optionId = (i: number) => `palette-result-${i}`;
  useEffect(() => { dialog.current?.showModal(); }, []);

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
          }} onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || !matches.length) return;
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              const next = (index + (event.key === "ArrowDown" ? 1 : matches.length - 1)) % matches.length;
              setIndex(next);
              document.getElementById(optionId(next))?.scrollIntoView({ block: "nearest" });
            } else if (event.key === "Enter" && selected) {
              event.preventDefault();
              open(selected);
            }
          }} />
      </label>
      <ul className="list" id="palette-results" role="listbox" aria-label="Destinations">
        {matches.map((item, i) => {
          const start = item.title.toLowerCase().indexOf(term);
          return <li className="r" id={optionId(i)} role="option" aria-selected={i === index} key={item.path}
            onClick={() => open(item)}>
            <Icon small name={item.kind === "page" ? "file" : item.kind === "chat" ? "chat" : "cmd"} />
            <span className="t">{term ? <>{item.title.slice(0, start)}<strong>{item.title.slice(start, start + term.length)}</strong>{item.title.slice(start + term.length)}</> : item.title}</span>
            <span className="m">{item.kind}</span>
          </li>;
        })}
      </ul>
      {!matches.length && <p className="no-results" role="status">No matches</p>}
      <div className="ft"><span><kbd>↑↓</kbd>move</span><span><kbd>↵</kbd>open</span><span><kbd>esc</kbd>close</span></div>
    </div>
  </dialog>;
}
