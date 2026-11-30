import { useEffect, type ReactNode } from "react";
import { Tabs } from "../surface/Tabs";
import { settingsRoute, surfaceRoutes, type SurfaceRoute } from "../surface/routes";
import "./settings-place.css";

// General is the Settings place itself; Accounts, Connections and Telemetry are its pages
const pages = surfaceRoutes.filter((route) => route === settingsRoute || route.parent === settingsRoute.id)
  .map((route) => ({ route, label: route === settingsRoute ? "General" : route.label[0]!.toUpperCase() + route.label.slice(1) }));

/** One Settings place: its pages as a list beside the page (one row on a narrow screen), and the page's own frame. */
export function SettingsPlace({ current, children }: { current: SurfaceRoute; children: ReactNode }) {
  const label = pages.find(({ route }) => route === current)?.label ?? "General";
  // the tab title names the page; it goes back to the app's name when Settings closes
  useEffect(() => {
    const before = document.title;
    document.title = `Settings · ${label}`;
    return () => { document.title = before; };
  }, [label]);
  return <div className="settings-place">
    <div className="settings-nav">
      <span className="settings-nav-title" aria-hidden="true">Settings</span>
      <Tabs label="Settings" tabs={pages.map(({ route, label }) => ({ path: route.path, label, current: route === current }))} />
    </div>
    {children}
  </div>;
}
