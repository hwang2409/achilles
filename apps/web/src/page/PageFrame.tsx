import { useLayoutEffect, useRef, useState } from "react";

type Props = { pageId: string; credential: string; revision: number };

export function acceptsBridgeMessage(event: MessageEvent, source: Window | null, pageId: string, revision: number) {
  const message = event.data;
  if (!source || event.source !== source || event.origin !== "null" || !message || message.pageId !== pageId || message.revision !== revision) return false;
  if (message.runtimeError) return true;
  if (Object.hasOwn(message, "eventsAfter")) return event.ports?.length === 1 &&
    (message.eventsAfter === null || (typeof message.eventsAfter === "string" && message.eventsAfter.length <= 84));
  if (typeof message.requestId === "string" && (Object.hasOwn(message, "serverRequest") || Object.hasOwn(message, "jobRequest"))) return true;
  if (typeof message.requestId !== "string" || typeof message.collection !== "string") return false;
  return ["list", "insert"].includes(message.method) || (["update", "delete"].includes(message.method) && typeof message.id === "string");
}

const BRIDGE_HTTP: Record<string, string> = { list: "GET", insert: "POST", update: "PATCH", delete: "DELETE" };

// a new page or revision remounts the frame: the open document runs the old code and only sends old-revision messages,
// and an error line or in-flight reply must not carry over to another page
export const PageFrame = (props: Props) => <Frame key={`${props.pageId}:${props.revision}`} {...props} />;

function Frame({ pageId, credential, revision }: Props) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [error, setError] = useState<string | null>(null);
  useLayoutEffect(() => {
    const lifetime = new AbortController();
    let polling = false;
    const onMessage = async (event: MessageEvent) => {
      if (!acceptsBridgeMessage(event, frame.current?.contentWindow ?? null, pageId, revision)) return;
      const message = event.data;
      if (message.runtimeError) {
        void fetch(`/api/pages/${encodeURIComponent(pageId)}/runtime-error`, { method: "POST", headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" }, body: JSON.stringify({ revision, error: String(message.runtimeError), line: message.line, column: message.column }) })
          .then(async (response) => {
            const report = response.ok ? await response.json() : null;
            setError(typeof report?.error === "string" && report.error ? report.error : "runtime error");
          })
          .catch(() => setError("runtime error"));
        return;
      }
      if (Object.hasOwn(message, "eventsAfter")) {
        // The port belongs to this document, unlike contentWindow, which survives navigation.
        const port = event.ports[0];
        const reply = (ok: boolean, result: unknown) => {
          if (!lifetime.signal.aborted) port.postMessage({ ok, result });
          port.close();
        };
        if (polling) return reply(false, "retry");
        polling = true;
        try {
          const headers = new Headers({ authorization: `Bearer ${credential}` });
          if (message.eventsAfter !== null) headers.set("x-achilles-event-cursor", message.eventsAfter);
          const response = await fetch(`/api/pages/${encodeURIComponent(pageId)}/events/live?revision=${revision}`, {
            headers, redirect: "error",
            signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(10_000)]),
          });
          if (!response.ok) return reply(false, response.status < 500 ? "stop" : "retry");
          const batch = await response.json();
          if (batch.events.some((value: { page_id: string }) => value.page_id !== pageId)) return reply(false, "stop");
          reply(true, batch);
        } catch { reply(false, "retry"); }
        finally { polling = false; }
        return;
      }
      // every call gets a reply, so the page's promise always settles; a failure rejects with {detail}
      const reply = (ok: boolean, result: unknown) => frame.current?.contentWindow?.postMessage({ requestId: message.requestId, ok, result }, "*");
      const job = Object.hasOwn(message, "jobRequest");
      if (job || Object.hasOwn(message, "serverRequest")) {
        const error = (code: string) => reply(false, { error: code, trace_id: crypto.randomUUID().replaceAll("-", "") });
        let body: string;
        try { body = JSON.stringify({ revision, request: job ? message.jobRequest : message.serverRequest }); }
        catch { return error("invalid_request"); }
        if (new TextEncoder().encode(body).length > 1024 * 1024) return error("request_too_large");
        try {
          const response = await fetch(`/api/pages/${encodeURIComponent(pageId)}/${job ? "jobs" : "route"}`, {
            method: "POST", headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" }, body,
            redirect: "error",
          });
          reply(response.ok, await response.json());
        } catch { error(job ? "jobs_unavailable" : "route_unavailable"); }
        return;
      }
      try {
        const record = message.method === "update" || message.method === "delete" ? `/${encodeURIComponent(message.id)}` : "";
        const path = `/api/pages/${encodeURIComponent(pageId)}/records/${encodeURIComponent(message.collection)}${record}`;
        const method = BRIDGE_HTTP[message.method];
        const response = await fetch(path, { method, headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" }, body: method === "POST" || method === "PATCH" ? JSON.stringify(message.document) : undefined });
        reply(response.ok, response.ok ? await response.json() : { detail: await response.text() });
      } catch (caught) { reply(false, { detail: String(caught) }); }
    };
    addEventListener("message", onMessage);
    return () => {
      lifetime.abort();
      removeEventListener("message", onMessage);
    };
  }, [credential, pageId, revision]);
  return <div className="page-frame">
    {error && <p className="page-error" role="alert" title={error}>this page hit an error: {error}</p>}
    <iframe ref={frame} title="custom page" sandbox="allow-scripts allow-forms allow-downloads allow-modals" src={`/api/pages/${encodeURIComponent(pageId)}/frame`} />
  </div>;
}
