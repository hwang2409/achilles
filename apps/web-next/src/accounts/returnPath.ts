import { destination, settings, type Destination } from "../layout/destinations";

/** Where a chat's auth error sends the person: Accounts in Settings, remembering the chat (or page) to go back to. */
export const accountsHref = (from: string) => `${settings.path}?${new URLSearchParams({ from })}#accounts`;

/** The chat or page Settings was opened from, read from `?from=`. Only an exact in-app chat or page route counts, so the
 * link can never lead to another site or to an arbitrary path. */
export function returnTarget(search: string): Destination | null {
  const from = new URLSearchParams(search).get("from");
  if (!from) return null;
  const target = destination(from);
  return target.kind !== "command" && target.path === from ? target : null;
}
