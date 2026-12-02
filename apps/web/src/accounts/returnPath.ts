import { chatIdOf, destination, pageIdOf, settings, type Destination } from "../layout/destinations";

/** Where a chat's auth error sends the person: Accounts in Settings, remembering the chat (or page) to go back to. */
export const accountsHref = (from: string) => `${settings.path}?${new URLSearchParams({ from })}#accounts`;

/** The chat or page Settings was opened from, read from `?from=`. Rule: internal chat and page destinations are valid
 * return targets (a page's chat must be able to return to its page); drafts, commands, and paths that are not canonical
 * in-app chat or page routes are rejected. */
export function returnTarget(search: string): Destination | null {
  const from = new URLSearchParams(search).get("from");
  if (!from) return null;
  const target = destination(from);
  return target.path === from && (chatIdOf(target) !== null || pageIdOf(target) !== null) ? target : null;
}
