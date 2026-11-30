import { createContext, useContext, type ReactNode } from "react";
import "./surface.css";

// The shell's build status strip and receipt; each route frame renders it once, under its own bar.
export const ShellDock = createContext<ReactNode>(null);
export const ShellDockSlot = () => <>{useContext(ShellDock)}</>;

export function ModuleFrame({ title, subtitle, actions, children }: { title: string; subtitle?: string; actions?: ReactNode; children: ReactNode }) {
  return <section className="module-frame">
    <header className="ui-page-header"><div><h1 title={title}>{title}</h1>{subtitle && <p className="ui-meta" title={subtitle}>{subtitle}</p>}</div>{actions}</header>
    <ShellDockSlot />
    <div className="module-body">{children}</div>
  </section>;
}

type StateProps = {
  kind: "empty" | "loading" | "failed" | "unsupported" | "offline" | "observer";
  title: string;
  detail?: string;
  action?: { label: string; run: () => void };
  // more than one action, or more to read: rendered under the copy
  children?: ReactNode;
};

export function ModuleState({ kind, title, detail, action, children }: StateProps) {
  return <div className="module-state ui-empty" data-state={kind}>
    <div className="module-state-copy" role={kind === "failed" || kind === "offline" ? "alert" : "status"}>
      <h2>{title}</h2>
      {detail && <p>{detail}</p>}
    </div>
    {kind === "loading" && <div className="module-skeleton" aria-hidden="true"><i /><i /><i /></div>}
    {action && <button type="button" className="ui-button" onClick={action.run}>{action.label}</button>}
    {children}
  </div>;
}

/** No zeta to talk to, in plain words with the next step. Settings pages use it; other places keep their own copy until their slice. */
export const ZetaOffline = ({ retry }: { retry: () => void }) =>
  <ModuleState kind="offline" title="Can't reach zeta right now" detail="Achilles keeps trying by itself. If this stays, restart zeta, then come back here." action={{ label: "Try now", run: retry }} />;
