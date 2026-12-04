import { useCallback, useEffect, useState } from "react";
import { chatIdOf, destination, destinationHref, home, pageIdOf, type Destination } from "./destinations";

const MAX_TABS = 8;
const tabKey = "achilles.open-tabs";
const lastKey = "achilles.last-tabs";

export type LastTab = { kind: "chat" | "page"; id: string };
/** The chat and page tabs a window last had open, by id only (no titles or text), so a new window can offer them once. */
export type LastTabs = { tabs: LastTab[]; active: number };

/** Reads the stored record defensively: any other shape (corrupt, older, or hand-edited) reads as no record. */
export function parseLastTabs(raw: string | null): LastTabs | null {
  let saved: unknown;
  try { saved = JSON.parse(raw ?? "null"); } catch { return null; }
  if (!saved || typeof saved !== "object" || !Array.isArray((saved as LastTabs).tabs)) return null;
  const tabs = (saved as LastTabs).tabs.filter((tab: unknown): tab is LastTab => !!tab && typeof tab === "object"
    && ((tab as LastTab).kind === "chat" || (tab as LastTab).kind === "page") && typeof (tab as LastTab).id === "string" && !!(tab as LastTab).id)
    .map(({ kind, id }) => ({ kind, id })).slice(0, MAX_TABS);
  const active = (saved as LastTabs).active;
  return tabs.length ? { tabs, active: Number.isInteger(active) && active >= 0 && active < tabs.length ? active : tabs.length - 1 } : null;
}
function lastTabsOf(tabs: Destination[], active: Destination): LastTabs {
  const kept = tabs.flatMap((tab): (LastTab & { tab: Destination })[] => {
    const chat = chatIdOf(tab), page = pageIdOf(tab);
    return chat ? [{ kind: "chat", id: chat, tab }] : page ? [{ kind: "page", id: page, tab }] : [];
  });
  return { tabs: kept.map(({ kind, id }) => ({ kind, id })), active: Math.max(0, kept.findIndex(({ tab }) => same(tab, active))) };
}
function readLastTabs() {
  try { return parseLastTabs(localStorage.getItem(lastKey)); } catch { return null; }
}

// tabs are the same destination when their paths match: chat titles change, chat routes do not.
const same = (a: Destination, b: Destination) => a.path === b.path;
function include(tabs: Destination[], active: Destination) {
  return tabs.some((tab) => same(tab, active)) ? tabs : [...tabs.slice(-(MAX_TABS - 1)), active];
}

function restoreTabs(active: Destination) {
  try {
    const saved: unknown = JSON.parse(sessionStorage.getItem(tabKey) ?? "[]");
    if (Array.isArray(saved)) {
      const tabs = saved.filter((tab): tab is [string, string] => Array.isArray(tab) && typeof tab[0] === "string" && typeof tab[1] === "string")
        .map(([path, title]) => same(destination(path), active) ? active : destination(path, title));
      return include(tabs.filter((tab, index) => tabs.findIndex((other) => same(other, tab)) === index).slice(0, MAX_TABS), active);
    }
  } catch { /* storage is optional */ }
  return [active];
}

// The URL requests Health only on a real page route. Tabs always keep the plain destination.
function fromLocation(item: Destination): Destination {
  return pageIdOf(item) && new URLSearchParams(location.search).get("panel") === "health"
    ? { ...item, openHealth: true } : item;
}

export function useWorkspace() {
  const [active, setActive] = useState(() => fromLocation(destination(location.pathname)));
  const [tabs, setTabs] = useState(() => restoreTabs(destination(location.pathname)));
  // a window that starts with only the home tab may offer the tabs another window last had; read before this window writes
  const [lastTabs, setLastTabs] = useState(() => tabs.length === 1 && tabs[0] === home ? readLastTabs() : null);
  useEffect(() => {
    const sync = () => {
      const routed = destination(location.pathname);
      const { openHealth } = fromLocation(routed);
      setTabs((open) => {
        const next = open.find((tab) => same(tab, routed)) ?? routed;
        setActive(openHealth ? { ...next, openHealth } : next);
        return include(open, next);
      });
    };
    window.addEventListener("popstate", sync);
    return () => window.removeEventListener("popstate", sync);
  }, []);
  useEffect(() => {
    try { sessionStorage.setItem(tabKey, JSON.stringify(tabs.map((tab) => [tab.path, tab.title]))); }
    catch { /* storage is optional */ }
    // opening any tab ends the offer
    if (tabs.some((tab) => tab !== home)) setLastTabs(null);
    // a window with no chat or page tab keeps the record as it is, so an empty new window never erases the offer
    const last = lastTabsOf(tabs, active);
    if (last.tabs.length) try { localStorage.setItem(lastKey, JSON.stringify(last)); } catch { /* storage is optional */ }
  }, [tabs, active]);

  const consumeHealth = useCallback((requested: Destination) => {
    const url = new URL(location.href);
    if (destination(url.pathname).path !== requested.path || url.searchParams.get("panel") !== "health") return;
    url.searchParams.delete("panel");
    history.replaceState(history.state, "", url);
    setActive((item) => {
      if (!same(item, requested) || !item.openHealth) return item;
      const { openHealth, ...plain } = item;
      return plain;
    });
  }, []);

  function open(item: Destination, replace = false, hash = "") {
    const { openHealth, ...plain } = item;
    const next = openHealth ? plain : item;
    const href = destinationHref(item) + hash;
    if (location.pathname !== next.path || openHealth || (hash && location.hash !== hash)) {
      if (replace) history.replaceState(null, "", href);
      else history.pushState(null, "", href);
    } else if (active.openHealth) consumeHealth(active);
    setActive(item);
    // leaving the home tab turns it into the destination, so it does not stay open beside it.
    if (active === home && next !== home) {
      setTabs((current) => include(current.some((tab) => same(tab, next)) ? current.filter((tab) => tab !== home) : current.map((tab) => tab === home ? next : tab), next));
    } else setTabs((current) => include(current.map((tab) => same(tab, next) ? next : tab), next));
  }

  // closing a tab only removes it here: the chat itself keeps running in zeta.
  function close(tab: Destination) {
    const index = tabs.findIndex((item) => same(item, tab));
    setTabs((current) => current.filter((item) => !same(item, tab)));
    if (same(active, tab)) open(tabs[index - 1] ?? tabs[index + 1] ?? home, true);
  }

  /** `from` became `to` (a new chat's first send created it): the tab and the address change in place, with no new history entry. */
  function replace(from: Destination, to: Destination) {
    if (location.pathname === from.path) history.replaceState(null, "", to.path);
    setActive((current) => same(current, from) ? to : current);
    setTabs((current) => current.some((tab) => same(tab, to)) ? current.filter((tab) => !same(tab, from)) : current.map((tab) => same(tab, from) ? to : tab));
  }

  /** Gives open chat tabs their current catalog titles (keyed by path). */
  function retitle(titles: ReadonlyMap<string, string>) {
    const fix = (tab: Destination) => {
      const title = titles.get(tab.path);
      return title && title !== tab.title ? { ...tab, title } : tab;
    };
    setTabs((current) => current.some((tab) => fix(tab) !== tab) ? current.map(fix) : current);
    setActive(fix);
  }

  /** Opens the offered tabs in their order, with `current` active, and ends the offer. */
  function reopen(next: Destination[], current: Destination) {
    history.pushState(null, "", current.path);
    setActive(current);
    setTabs(next);
  }

  return { active, tabs, open, close, replace, retitle, lastTabs, reopen, consumeHealth };
}
