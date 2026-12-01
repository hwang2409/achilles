import { useEffect, useRef, useSyncExternalStore } from "react";
import { Button } from "../layout/Button";
import { readBuild, type Build, type BuiltPage, type RunStore } from "./buildActivity";
import { end, openOnce } from "./buildOwner";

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
 * A build this tab started opens its page once when the build is done; a build's end gives back its create mode lease.
 */
export function BuildReceipt({ pageId, sessionId, store, retry, open }: {
  pageId: string; sessionId: string; store: Pick<RunStore, "getState" | "getItem" | "subscribe">;
  retry: ((request: string) => void) | null; open: (page: BuiltPage) => void;
}) {
  useSyncExternalStore(store.subscribe, store.getState); // a new store state renders the build again
  const build = readBuild(store);
  const page = build?.pages.at(-1);
  const ended = build?.state === "done" || build?.state === "failed" || build?.state === "unfinished";
  useEffect(() => {
    if (ended) void end(pageId, sessionId).catch((error: unknown) => console.error(error));
  }, [ended, pageId, sessionId]);
  useEffect(() => {
    if (build?.state === "done" && page && openOnce(sessionId)) open(page);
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
