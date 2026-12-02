import { afterEach, describe, expect, test } from "bun:test";
import type { ApiChat } from "./chat/chatCatalogOwner";
import { createNotifier, focusApproval, type Note } from "./notify";

const row = (state: ApiChat["last_state"], version: number, id = "s1"): ApiChat => ({
  session_id: id, purpose: "chat", page_id: "home", page_title: "home", title: "fixture chat", first_title: null,
  updated_at: "2026-01-01", last_state: state, state_version: version, archived_at: null,
});

function tab(show = { on: true }) {
  const notes: Note[] = [];
  const hidden: string[] = [];
  return { notes, hidden, show, notifier: createNotifier({ show: (note) => notes.push(note), hide: (tag) => hidden.push(tag), shouldShow: () => show.on }) };
}
const said = (notes: Note[]) => notes.map((note) => [note.title, note.item.path, note.approval]);

describe("createNotifier", () => {
  test("one note per approval transition, to the approval; never for what a first load already sees", () => {
    const { notes, notifier } = tab();
    notifier.update([row("approval", 1, "waiting"), row("running", 1)]);
    expect(notes).toEqual([]);
    notifier.update([row("approval", 1, "waiting"), row("approval", 2)]);
    // a list reload (a reconnect) with the same rows repeats nothing
    notifier.update([row("approval", 1, "waiting"), row("approval", 2)]);
    expect(notes.map((note) => note.tag)).toEqual(["s1"]);
    expect(said(notes)).toEqual([["fixture chat needs you", "/chats/s1", true]]);
  });

  test("a run that ends idle says finished; an approval answered and run again notifies again", () => {
    const { notes, notifier } = tab();
    for (const [state, version] of [["running", 1], ["approval", 2], ["running", 3], ["idle", 4], ["running", 5], ["approval", 6]] as const) notifier.update([row(state, version)]);
    expect(said(notes)).toEqual([
      ["fixture chat needs you", "/chats/s1", true],
      ["fixture chat finished", "/chats/s1", false],
      ["fixture chat needs you", "/chats/s1", true],
    ]);
  });

  test("a chat that stops waiting closes its note, so it is not clicked later; other transitions close nothing", () => {
    const { hidden, notifier } = tab();
    for (const [state, version] of [["running", 1], ["approval", 2], ["running", 3], ["idle", 4], ["approval", 5], ["idle", 6]] as const) notifier.update([row(state, version)]);
    expect(hidden).toEqual(["s1", "s1"]);
  });

  test("a transition while the tab may not show (visible, not the leader, or off) is spent, not shown later", () => {
    const { notes, show, notifier } = tab({ on: false });
    notifier.update([row("running", 1)]);
    notifier.update([row("approval", 2)]);
    show.on = true;
    notifier.update([row("approval", 2)]);
    expect(notes).toEqual([]);
  });
});

describe("focusApproval", () => {
  const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  const frames = async (n: number) => { for (let i = 0; i < n; i++) await frame(); };
  afterEach(() => { document.body.innerHTML = ""; });
  // the composer has focus; the approval card (when present) has its answer buttons
  function chat() {
    document.body.innerHTML = '<textarea aria-label="composer"></textarea>';
    document.querySelector<HTMLElement>("textarea")!.focus();
    return () => document.body.insertAdjacentHTML("beforeend", '<div class="approval-actions"><button>approve</button></div>');
  }
  const focused = () => document.activeElement?.textContent || document.activeElement?.getAttribute("aria-label");

  test("the chat shows and waits, its card renders late: approve takes focus when the card comes", async () => {
    const card = chat();
    let shown: boolean | null = null;
    focusApproval(() => shown);
    await frames(2);
    shown = true;
    await frames(2);
    expect(focused()).toBe("composer");
    card();
    await frames(2);
    expect(focused()).toBe("approve");
  });

  test("the chat loads and does not wait: the intent ends, and a later approval keeps focus where it is", async () => {
    const card = chat();
    let shown: boolean | null = null;
    focusApproval(() => shown);
    await frame();
    shown = false;
    await frames(2);
    shown = true;
    card();
    await frames(2);
    expect(focused()).toBe("composer");
  });
});
