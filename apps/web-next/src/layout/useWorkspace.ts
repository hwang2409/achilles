import { useEffect, useState } from "react";
import { destination, home, type Destination } from "./destinations";

const MAX_TABS = 8;
const tabKey = "achilles.open-tabs";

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

export function useWorkspace() {
  const [active, setActive] = useState(() => destination(location.pathname));
  const [tabs, setTabs] = useState(() => restoreTabs(active));
  useEffect(() => {
    const sync = () => {
      setTabs((open) => {
        const next = open.find((tab) => same(tab, destination(location.pathname))) ?? destination(location.pathname);
        setActive(next);
        return include(open, next);
      });
    };
    window.addEventListener("popstate", sync);
    return () => window.removeEventListener("popstate", sync);
  }, []);
  useEffect(() => {
    try { sessionStorage.setItem(tabKey, JSON.stringify(tabs.map((tab) => [tab.path, tab.title]))); }
    catch { /* storage is optional */ }
  }, [tabs]);

  function open(next: Destination, replace = false) {
    if (location.pathname !== next.path) {
      if (replace) history.replaceState(null, "", next.path);
      else history.pushState(null, "", next.path);
    }
    setActive(next);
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

  return { active, tabs, open, close, replace, retitle };
}
