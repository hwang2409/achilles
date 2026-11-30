import { useEffect, useId, useRef, useState } from "react";
import type { ZetaClient } from "@fulcrum/zeta";
import { supportsFeature } from "../zeta";
import { ACCOUNT_LIST_IDLE_FEATURE, readAccounts } from "../zeta/accounts";
import { parseDefaults } from "../settings/SettingsModule";
import { chatHref, timeLabel, titleOf, useOnScreen, type useAgentNavAdapter } from "../surface/AgentNavAdapter";
import { settingsHref, surfaceHref } from "../surface/routes";
import type { useActiveChat } from "../useActiveChat";
import { buildLabel, buildRequest, groupTries, type BuildActivity, type BuildRow } from "./buildActivity";
import { ShellDockSlot } from "../surface/ModuleState";
import { Button } from "../surface/Button";
import { restoreFocus } from "../keyboard";
import "./create.css";

const starters = [
  "a reading list with statuses",
  "expenses by category",
  "grade eval runs on a rubric",
  "a weekly habit tracker",
];

// the login command when zeta's default provider is claude or codex and has no usable account, else null. only a hint: the guess is
// wrong for API-key mode or when serve runs another provider, so the build stays available and reports a real missing login itself.
function useMissingLogin(client: ZetaClient | null) {
  const [missing, setMissing] = useState<string | null>(null);
  useEffect(() => {
    if (!client || !supportsFeature(client, ACCOUNT_LIST_IDLE_FEATURE)) return;
    let live = true;
    Promise.all([client.request("state_settings", { collection: "mcp", limit: 1 }), readAccounts(client)]).then(([settings, { accounts }]) => {
      const provider = parseDefaults(settings)?.provider;
      const login = provider === "codex" ? "codex" : provider === "claude" ? "anthropic" : null;
      // other providers (a test or local model) need no account login
      const ready = !login || accounts.some((row) => row.available && row.account.startsWith(`${login}:`));
      if (live) setMissing(ready ? null : `zeta login ${login}`);
    }, () => {});
    return () => { live = false; };
  }, [client]);
  return missing;
}

export function CreateLanding({ build, nav, activity, client }: { activity: BuildActivity; build: ReturnType<typeof useActiveChat>["build"]; nav: ReturnType<typeof useAgentNavAdapter>; client: ZetaClient | null }) {
  const missingLogin = useMissingLogin(client);
  const prompt = useRef<HTMLTextAreaElement>(null);
  const submit = useRef<HTMLButtonElement>(null);
  const { catalog, pageCatalog } = nav;
  const made = pageCatalog.items?.filter((page) => page.created_by_route != null);
  const rows = groupTries(activity.rows);
  // a failed start from the form or from "Try again" puts focus in the box, above the error
  useEffect(() => {
    const focused = document.activeElement;
    if (build.error && (focused === submit.current || focused === document.body || focused?.closest(".build-why"))) prompt.current?.focus();
  }, [build.error]);
  const [notice, setNotice] = useState<string | null>(null);
  // "Try again" builds the failed request itself and leaves the text in the box as typed. A request that may be cut
  // (only its title is known) never runs unseen: it goes in the box for a check, unless the box holds other text.
  const tryAgain = build.pending || build.locked || build.unavailable ? undefined : ({ text, cut }: { text: string; cut: boolean }) => {
    if (!cut) { setNotice(null); void build.start(text); return; }
    if (build.draft.trim() && build.draft !== text) { setNotice("Only the title of this build was saved, and it may be cut, so it needs a check before it runs. Empty the box, then press Try again to load it."); return; }
    build.setDraft(text);
    setNotice("Only the title of this build was saved, and it may be cut. Check the end of it in the box, then press build page.");
    prompt.current?.focus();
  };
  // a retry resends the text of the failed attempt under its delivery id; say so when that is a Try again request, not the box
  const retried = build.error && build.retrying !== undefined && build.retrying !== build.draft ? Array.from(build.retrying) : undefined;
  const retrying = retried && (retried.length > 80 ? `${retried.slice(0, 80).join("")}…` : retried.join(""));
  return <>
    <header className="create-heading"><strong>Create</strong></header>
    <ShellDockSlot />
    <div className="create-scroll">
      <div className="create-landing">
        <h1>what should we build?</h1>
        {missingLogin && <p data-testid="login-hint">no model login found. if builds fail, run <code>{missingLogin}</code> in a terminal or sign in on the <a href={settingsHref("accounts")}>Accounts page</a>.</p>}
        <form onSubmit={(event) => { event.preventDefault(); setNotice(null); void build.start(); }} aria-busy={build.pending}>
          <textarea ref={prompt} aria-label="describe your page" aria-describedby="create-build-status" value={build.draft}
            readOnly={build.pending || build.locked} placeholder="a page to track…" onChange={(event) => build.setDraft(event.target.value)} />
          <div className="create-form-actions">
            <span data-testid="build-facts">create on · runs in a new chat · {build.approvalMode === "ask" ? "ask before running tools" : build.approvalMode === "allow" ? "auto-approve tools" : "checking approval mode…"}</span>
            <button ref={submit} type="submit" aria-disabled={build.unavailable || !build.draft.trim()} aria-busy={build.unavailable || undefined}>{build.unavailable ? "starting…" : build.error ? "retry build" : "build page"}</button>
          </div>
          <div id="create-build-status" className="create-build-status" role={build.error ? "alert" : "status"}>
            {build.error ?? (build.pending ? "starting your build chat…" : notice)}
            {retrying && <span data-testid="build-retrying"> Retry build sends the earlier request again: “{retrying}”</span>}
          </div>
        </form>
        <div className="create-starters" aria-label="starter prompts">
          {starters.map((starter) => <button type="button" key={starter} disabled={build.pending || build.locked} onClick={() => { build.setDraft(starter); prompt.current?.focus(); }}>{starter}</button>)}
        </div>
        <section aria-labelledby="create-open">
          <header><h2 id="create-open">Recent builds</h2>{(activity.stale || activity.rows.some((row) => row.reason)) && <div className="create-refresh">
            {activity.stale && <span id="create-refresh-why">zeta was busy</span>}
            {/* the button unmounts once used: a keyboard user keeps their place on the first build row on screen, not <body> */}
            <Button variant="ghost" aria-describedby={activity.stale ? "create-refresh-why" : undefined} onClick={(event) => {
              if (event.detail === 0 && document.activeElement === event.currentTarget) restoreFocus(...event.currentTarget.closest("section")!.querySelectorAll("li > a"));
              activity.refresh();
            }}>Refresh</Button></div>}</header>
          {!rows.length ? catalog.error ? <p>Could not load builds. <Button onClick={catalog.reload}>Retry</Button></p>
            : catalog.loading ? <p role="status">Reading recent builds…</p> : <p>Your builds will show in this list. Describe a page above and press build page.</p>
            : <ul>{rows.slice(0, 4).map((row) => <BuildCard key={row.chat.session_id} row={row} onScreen={activity.onScreen} tryAgain={tryAgain} locked={build.locked} />)}</ul>}
        </section>
        <section aria-labelledby="create-made">
          <header><h2 id="create-made">Made here</h2><a href={surfaceHref("/pages")}>All pages</a></header>
          {pageCatalog.error ? <p>Could not load pages.</p> : made === undefined ? <p role="status">Reading pages…</p>
            : !made.length ? <p>Pages you build appear here.</p>
            : <ul className="create-made">{made.map((page) => <li key={page.id}><a href={surfaceHref(page.route)}><strong>{page.title}</strong><small>{page.route}</small></a></li>)}</ul>}
        </section>
      </div>
    </div>
  </>;
}

function BuildCard({ row, onScreen, tryAgain, locked }: { row: BuildRow & { tries: number }; onScreen: (id: string, shown: boolean) => void; tryAgain?: (request: { text: string; cut: boolean }) => void; locked: boolean }) {
  const { chat, state, reason, tools, results, why, tries } = row;
  const request = buildRequest(row);
  const lockedWhy = useId();
  const label = buildLabel(row);
  const seen = useOnScreen(chat.session_id, onScreen);
  return <li ref={seen} data-state={state ?? undefined} data-last-known={reason ? "" : undefined}>
    <a href={chatHref(chat)}><span><strong>{titleOf(chat)}</strong>
      <small className="build-meta">{label && <><em title={label}>{label.replaceAll(" · ", " ·\u00a0")}</em>{" · "}</>}{tries > 1 && `${tries} tries · `}<time dateTime={chat.updated_at}>{timeLabel(chat.updated_at)}</time></small></span>
      <b>{state === "needs you" && !reason ? "Answer" : "Open chat"}</b></a>
    {state === "failed" && <p className="build-why">{why ?? "The page could not be built"}.
      {request && <Button disabled={!tryAgain} aria-describedby={locked ? lockedWhy : undefined} onClick={() => tryAgain?.(request)}>Try again</Button>}
      {request && locked && <small id={lockedWhy}>Retry the build above first.</small>}</p>}
    {tools.length > 0 && <small className="build-tools">{tools.map((tool) => tool.replace(/^achilles__/, "")).join(" ·\u00a0")}</small>}
    {results.length > 0 && <ul className="build-results" aria-label="result pages">{results.map((route) => <li key={route}><a href={surfaceHref(route)}>{route}</a></li>)}</ul>}
  </li>;
}
