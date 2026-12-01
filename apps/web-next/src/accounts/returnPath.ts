import { commands, destination, settings, type Destination } from "../layout/destinations";

/** Where a chat's auth error sends the person: Accounts in Settings, remembering the chat (or page) to go back to. */
export const accountsHref = (from: string) => `${settings.path}?${new URLSearchParams({ from })}#accounts`;

/** The chat or page Settings was opened from, read from `?from=`. Rule: internal chat and page destinations are valid
 * return targets (a page's chat must be able to return to its page); anything else (another site, a command route, or an
 * unknown or non-canonical path) is rejected, so the link can never lead outside the app or to an arbitrary path. */
export function returnTarget(search: string): Destination | null {
  const from = new URLSearchParams(search).get("from");
  if (!from) return null;
  const target = destination(from);
  return !commands.includes(target) && target.path === from ? target : null;
}
