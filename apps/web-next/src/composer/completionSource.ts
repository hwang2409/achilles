import { completePath, listSlashCommands, MODEL_INPUT_IDS_FEATURE, type ZetaClient } from "@fulcrum/zeta";
import { supportsFeature, supportsRequest } from "../zeta/connection";
import { webSlashCommands } from "./commands";

export function completionSource(target: () => { client: ZetaClient; sessionId: string } | undefined) {
  const stillCurrent = ({ client, sessionId }: NonNullable<ReturnType<typeof target>>) => {
    const current = target();
    return current?.client === client && current.sessionId === sessionId;
  };
  return {
    async slash(signal: AbortSignal) {
      const current = target();
      if (!current || signal.aborted || !supportsFeature(current.client, MODEL_INPUT_IDS_FEATURE) || !supportsRequest(current.client, "slash_list") || !supportsRequest(current.client, "slash_run")) return null;
      const result = await listSlashCommands(current.client, current.sessionId, false, { signal });
      return !signal.aborted && stillCurrent(current) ? webSlashCommands(result.commands) : null;
    },
    async paths(text: string, signal: AbortSignal) {
      const current = target();
      if (!current || signal.aborted || !supportsRequest(current.client, "path_complete")) return { kind: "unavailable" } as const;
      const result = await completePath(current.client, current.sessionId, text, { signal });
      return !signal.aborted && stillCurrent(current) ? result : { kind: "unavailable" } as const;
    },
  };
}
