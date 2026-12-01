import { useEffect, useRef, useSyncExternalStore } from "react";
import { Button } from "../layout/Button";
import { readBuild, type Build, type BuiltPage, type RunStore } from "./buildActivity";

const WATCH_KEY = "achilles:build-watch";
const watched = (): string[] => {
  try { const ids: unknown = JSON.parse(sessionStorage.getItem(WATCH_KEY) ?? "[]"); return Array.isArray(ids) ? ids.filter((id) => typeof id === "string") : []; }
  catch { return []; }
};
const writeWatched = (ids: string[]) => { try { sessionStorage.setItem(WATCH_KEY, JSON.stringify(ids)); } catch { /* storage is optional */ } };
/** This tab started the build `sessionId` (New page): its finished page opens here, also after a reload of this tab. */
export const watchBuild = (sessionId: string) => writeWatched([...watched().filter((id) => id !== sessionId), sessionId]);
/** Whether this tab started the build `sessionId` and still waits for its page. */
export const isWatched = (sessionId: string) => watched().includes(sessionId);

const LINE: Record<Build["state"], string> = {
  building: "Building the page…",
  "needs you": "Building the page · waiting for your answer",
  done: "Page built",
  unfinished: "The build ended without a page",
  failed: "The page could not be built",
};

/**
 * The receipt of a page build chat: its progress, the pages it built, or why it failed with an explicit Try again.
 * `retry` sends the build's first message again in this chat, or is null while the composer cannot send it now.
 * A build this tab started (`watchBuild`) opens its page once the build is done.
 */
export function BuildReceipt({ sessionId, store, retry, open }: {
  sessionId: string; store: Pick<RunStore, "getState" | "getItem" | "subscribe">;
  retry: ((request: string) => void) | null; open: (page: BuiltPage) => void;
}) {
  useSyncExternalStore(store.subscribe, store.getState); // a new store state renders the build again
  const build = readBuild(store);
  const page = build?.pages.at(-1);
  useEffect(() => {
    if (build?.state !== "done" || !page || !isWatched(sessionId)) return;
    writeWatched(watched().filter((id) => id !== sessionId));
    open(page);
  }, [build?.state, page?.id, sessionId]);
  // one Try again per failure: a double click sends the request once
  const tried = useRef(false);
  if (build?.state !== "failed") tried.current = false;
  if (!build) return null;
  const why = build.state === "failed" && build.why ? `${build.why}.` : build.state === "failed" ? `${LINE.failed}.` : LINE[build.state];
  return <div className="notice build-receipt" role="status" aria-busy={build.state === "building"}>
    <p>{why}{build.state === "done" && page && <> · {page.title}</>}</p>
    {build.state === "done" && build.pages.map((built) => <Button key={built.id} className="btn" onClick={() => open(built)}>
      {build.pages.length > 1 ? `Open ${built.title}` : "Open page"}
    </Button>)}
    {build.state === "failed" && <Button className="btn" aria-disabled={!retry || undefined} onClick={() => {
      if (!retry || tried.current) return;
      tried.current = true;
      retry(build.request);
    }}>Try again</Button>}
  </div>;
}
