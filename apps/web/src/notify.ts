import { useEffect, useRef, useState } from "react";
import { useSettings } from "./settings/settingsStore";
import { chatDestination, type Destination } from "./layout/destinations";
import { titleOf, type ApiChat } from "./chat/chatCatalogOwner";

/**
 * Browser notifications for chat rows (opt-in in Settings). A row that turns "approval" says "<title> needs you"; a row
 * that goes from running to idle says "<title> finished". Only while this tab is hidden, and only in the leader tab.
 * Each tab compares a row with the state it last saw, so a list reload (a reconnect, focus, another tab's write) repeats
 * nothing; the tag (the chat) makes the browser replace, not add, a note shown twice in a leader handover.
 */
/** `approval`: the note says the chat needs you, so its click takes focus to the approval. */
export type Note = { tag: string; title: string; item: Destination; approval: boolean };
export type Notifier = { update(chats: readonly ApiChat[]): void };

export function createNotifier({ show, hide, shouldShow }: {
  show(note: Note): void;
  // the chat no longer waits: its "needs you" note goes, so it is not clicked later
  hide(tag: string): void;
  // read at each transition: the setting is on, this tab leads, and it is hidden
  shouldShow(): boolean;
}): Notifier {
  const last = new Map<string, ApiChat["last_state"]>();
  return {
    update(chats) {
      for (const chat of chats) {
        const before = last.get(chat.session_id);
        last.set(chat.session_id, chat.last_state);
        // a chat seen for the first time is no transition: a page load never notifies for what was already waiting
        if (before === undefined || before === chat.last_state) continue;
        if (before === "approval") hide(chat.session_id);
        const kind = chat.last_state === "approval" ? "needs you" : before === "running" && chat.last_state === "idle" ? "finished" : null;
        if (!kind || !shouldShow()) continue;
        const title = titleOf(chat);
        show({ tag: chat.session_id, title: `${title} ${kind}`, item: chatDestination(chat.session_id, title), approval: kind === "needs you" });
      }
    },
  };
}

/**
 * One leader among this browser's tabs: a Web Lock that every tab waits for. A tab the user shows takes it (steal), so
 * the leader is the tab seen last, and a visible achilles tab means no notification. A closed leader hands it on.
 */
export function leadTabs(locks: LockManager, doc: Document): { leader(): boolean; stop(): void } {
  let leader = false;
  let stopped = false;
  let queued: AbortController | null = null;
  let release = () => {};
  const request = (steal: boolean) => {
    queued?.abort();
    const own = queued = new AbortController();
    const hold = () => { if (own !== queued) return; leader = true; return new Promise<void>((resolve) => { release = resolve; }); };
    void (steal ? locks.request("achilles:notify", { steal: true }, hold) : locks.request("achilles:notify", { signal: own.signal }, hold))
      .catch(() => {})
      // the lock was stolen or released: wait in line again
      .finally(() => { if (own === queued) { leader = false; if (!stopped) request(false); } });
  };
  const shown = () => { if (doc.visibilityState === "visible" && !leader) request(true); };
  request(doc.visibilityState === "visible");
  doc.addEventListener("visibilitychange", shown);
  return {
    leader: () => leader,
    stop: () => { stopped = true; doc.removeEventListener("visibilitychange", shown); queued?.abort(); queued = null; leader = false; release(); },
  };
}

export const notificationsSupported = () => typeof Notification !== "undefined" && typeof navigator !== "undefined" && Boolean(navigator.locks);

/** Turning notifications on asks the browser once; true when it may show them. */
export async function allowNotifications(): Promise<boolean> {
  if (!notificationsSupported()) return false;
  if (Notification.permission === "default") await Notification.requestPermission();
  return Notification.permission === "granted";
}

const APPROVAL_WAIT_MS = 2000;
/**
 * After a "needs you" click: once the chat shows and waits, its approval card's first answer takes focus (the card can
 * render a few frames after the state). `waiting()` reads the shown chat: null while it is not shown yet, else whether
 * it waits. The intent ends at the first of: the answer takes focus, the chat shows and does not wait, or APPROVAL_WAIT_MS.
 */
export function focusApproval(waiting: () => boolean | null, start = performance.now()) {
  const shown = waiting();
  if (shown === false || performance.now() - start > APPROVAL_WAIT_MS) return;
  const action = shown && document.querySelector<HTMLElement>(".approval-actions button:not([aria-disabled=true])");
  if (action) action.focus();
  else requestAnimationFrame(() => focusApproval(waiting, start));
}

type Shown = { sessionId: string; state: ApiChat["last_state"] } | null;
/** Notifies for the chat rows this tab lists, while the setting is on. A note's click shows this tab with that chat;
 * `shown` is the shown chat and its live state. */
export function useChatNotifications(chats: readonly ApiChat[], open: (item: Destination) => void, shown: Shown) {
  const on = useSettings().notify && notificationsSupported();
  const [notifier, setNotifier] = useState<Notifier | null>(null);
  const opener = useRef(open);
  opener.current = open;
  const current = useRef(shown);
  current.current = shown;
  useEffect(() => {
    if (!on) return;
    const lead = leadTabs(navigator.locks, document);
    const shown = new Map<string, Notification>();
    setNotifier(createNotifier({
      hide: (tag) => { shown.get(tag)?.close(); shown.delete(tag); },
      shouldShow: () => Notification.permission === "granted" && lead.leader() && document.visibilityState === "hidden",
      show: ({ tag, title, item, approval }) => {
        const note = new Notification(title, { tag });
        shown.set(tag, note);
        note.onclick = () => {
          window.focus();
          note.close();
          opener.current(item);
          if (approval) focusApproval(() => current.current?.sessionId === tag ? current.current.state === "approval" : null);
        };
      },
    }));
    return () => { lead.stop(); setNotifier(null); };
  }, [on]);
  useEffect(() => { notifier?.update(chats); }, [notifier, chats]);
}
