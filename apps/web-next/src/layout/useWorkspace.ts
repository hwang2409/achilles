import { useEffect, useState } from "react";
import { destination, home, type Destination } from "./destinations";

const MAX_TABS = 8;
const tabKey = "achilles.open-tabs";

function include(tabs: Destination[], active: Destination) {
  return tabs.some((tab) => tab === active) ? tabs : [...tabs.slice(-(MAX_TABS - 1)), active];
}

function restoreTabs(active: Destination) {
  try {
    const saved: unknown = JSON.parse(sessionStorage.getItem(tabKey) ?? "[]");
    if (Array.isArray(saved)) {
      return include([...new Set(saved.filter((path): path is string => typeof path === "string").map(destination))].slice(0, MAX_TABS), active);
    }
  } catch { /* storage is optional */ }
  return [active];
}

export function useWorkspace() {
  const [active, setActive] = useState(() => destination(location.pathname));
  const [tabs, setTabs] = useState(() => restoreTabs(active));
  useEffect(() => {
    const sync = () => {
      const next = destination(location.pathname);
      setActive(next);
      setTabs((open) => include(open, next));
    };
    window.addEventListener("popstate", sync);
    return () => window.removeEventListener("popstate", sync);
  }, []);
  useEffect(() => {
    try { sessionStorage.setItem(tabKey, JSON.stringify(tabs.map((tab) => tab.path))); }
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
      setTabs((current) => include(current.includes(next) ? current.filter((tab) => tab !== home) : current.map((tab) => tab === home ? next : tab), next));
    } else setTabs((current) => include(current, next));
  }

  function close(tab: Destination) {
    const index = tabs.indexOf(tab);
    setTabs((current) => current.filter((item) => item !== tab));
    if (active === tab) open(tabs[index - 1] ?? tabs[index + 1] ?? home, true);
  }

  return { active, tabs, open, close };
}
