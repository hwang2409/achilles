import { webSocketTransport, type Transport } from "@fulcrum/zeta";

export type HostedTransport = {
  readonly fixedSessionId: string | null;
  open(): Promise<Transport>;
};

/** A present but malformed marker must not enable direct discovery. */
export function takeHostedTransport(): HostedTransport | undefined {
  const markers = [...document.querySelectorAll<HTMLMetaElement>('meta[name="achilles-zeta"]')];
  if (!markers.length) return undefined;
  const content = markers[0].content;
  for (const marker of markers) marker.remove();
  let fixedSessionId: string | null = null;
  try {
    const data = JSON.parse(content);
    if (markers.length === 1 && data.transport === "hosted" && Object.keys(data).length === 2 &&
        typeof data.fixed_session_id === "string" && /^[0-9a-f]{32}$/.test(data.fixed_session_id)) fixedSessionId = data.fixed_session_id;
  } catch { /* malformed hosted metadata */ }
  return { fixedSessionId, open: () => webSocketTransport(new URL("/api/zeta/socket", location.origin).toString()) };
}
