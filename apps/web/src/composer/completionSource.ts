import { completePath, listSlashCommands, PATH_COMPLETION_FEATURE, MODEL_INPUT_IDS_FEATURE, runSlashCommand, sendModelInput, type ZetaClient } from "@fulcrum/zeta";
import { supportsFeature, supportsRequest } from "../zeta/connection";
import { webSlashCommands } from "./commands";

/** What the composer reads from and runs in its chat's zeta session: slash commands and `@` paths. */
export function completionSource(target: () => { client: ZetaClient; sessionId: string } | undefined) {
  const stillCurrent = ({ client, sessionId }: NonNullable<ReturnType<typeof target>>) => {
    const current = target();
    return current?.client === client && current.sessionId === sessionId;
  };
  // an older zeta (no slash requests, or no opaque model input) lists and runs nothing
  const slashTarget = () => {
    const current = target();
    return current && supportsFeature(current.client, MODEL_INPUT_IDS_FEATURE) && supportsRequest(current.client, "slash_list") && supportsRequest(current.client, "slash_run") ? current : undefined;
  };
  return {
    async slash(signal: AbortSignal) {
      const current = slashTarget();
      if (!current || signal.aborted) return null;
      const result = await listSlashCommands(current.client, current.sessionId, false, { signal });
      return !signal.aborted && stillCurrent(current) ? webSlashCommands(result.commands) : null;
    },
    /** Runs `/name arg` in the session. A prompt the command makes goes out as its own message, so the transcript shows it.
     * Returns the text to show, or throws why the command did not run. */
    async run(text: string): Promise<string | null> {
      const current = slashTarget();
      if (!current) throw new Error(`commands are not available here: ${text}. use // to send a literal slash.`);
      const result = await runSlashCommand(current.client, current.sessionId, text);
      if (result.kind === "output") return result.text;
      if (result.kind === "error") throw new Error(result.text);
      if (result.kind === "client_only") throw new Error(`${text} runs only in the zeta terminal.`);
      if (result.kind === "unknown") throw new Error(`${text} is not a command. use // to send it as a message.`);
      if (result.kind === "model_input" && result.input_id && stillCurrent(current)) {
        if ("accepted" in await sendModelInput(current.client, current.sessionId, result.input_id)) return null;
        throw new Error("zeta did not accept the command's message.");
      }
      throw new Error("zeta sent a reply this page cannot read.");
    },
    async paths(text: string, signal: AbortSignal) {
      const current = target();
      if (!current || signal.aborted || !supportsRequest(current.client, "path_complete")) return { kind: "unavailable", feature: PATH_COMPLETION_FEATURE } as const;
      const result = await completePath(current.client, current.sessionId, text, { signal });
      return !signal.aborted && stillCurrent(current) ? result : { kind: "unavailable", feature: PATH_COMPLETION_FEATURE } as const;
    },
  };
}
