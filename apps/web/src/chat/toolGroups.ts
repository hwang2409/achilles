import type { OutlineItem, RunItem } from "@fulcrum/core";
import { toolBaseName, verbForm, type Verb } from "./toolPhrase";
import { showsNothing, type Unran } from "./toolRowState";

/** A tool row's place in a run of adjacent tool calls. Only the first row (the head) carries the member ids. */
export type ToolGroupRow = { head: string; members?: readonly string[]; open: boolean };

type Source = {
  getOutlineSnapshot(): { items: readonly OutlineItem[] };
  subscribeOutline(listener: () => void): () => void;
  getItem(id: string): RunItem | undefined;
};

/** Runs of two or more tool calls with nothing shown between them, in outline order. */
export function findToolGroups(outline: readonly OutlineItem[], getItem: Source["getItem"]): string[][] {
  const pending = new Set<string>();
  for (const { id, kind } of outline) {
    if (kind !== "approval") continue;
    const approval = getItem(id);
    if (approval?.type === "approval" && !approval.ended && approval.request.type === "approval_request") pending.add(approval.request.tool_call.id);
  }
  const groups: string[][] = [];
  let run: string[] = [];
  const close = () => { if (run.length > 1) groups.push(run); run = []; };
  let turn: string | undefined;
  for (const { id, kind, turnId } of outline) {
    if (turnId !== turn) close();
    turn = turnId;
    if (kind === "tool") {
      const item = pending.size ? getItem(id) : undefined;
      if (item?.type === "tool" && pending.has(item.tool_call.id)) close();
      else run.push(id);
    }
    else if (kind !== "message" || !showsNothing(getItem(id))) close();
  }
  close();
  return groups;
}

type Kind = { verb: Verb; rest?: string; noun: string; plural: string };
const FILE = { noun: "file", plural: "files" };
const KINDS: Record<string, Kind> = {
  read: { verb: "read", ...FILE },
  read_page_file: { verb: "read", ...FILE },
  edit: { verb: "edit", ...FILE },
  write: { verb: "write", ...FILE },
  bash: { verb: "run", noun: "command", plural: "commands" },
  websearch: { verb: "search", rest: " the web", noun: "time", plural: "times" },
  fetch: { verb: "fetch", noun: "URL", plural: "URLs" },
};
const OTHER: Kind = { verb: "use", noun: "tool", plural: "tools" };
const REST: Kind = { verb: "use", noun: "other tool", plural: "other tools" };
const MOST_PARTS = 3;

const UNRAN: readonly Unran[] = ["denied", "not answered", "stopped"];
/** A group member: its tool name, with how it ended when it never ran. */
export type GroupCall = string | { name: string; word?: Unran };

/** "Read 4 files", "Ran 3 commands", "Read 2 files, edited 1, ran 1 command"; past three kinds the two largest stay,
 *  "Read 14 files, ran 4 commands, used 3 other tools". While a call runs the verbs say so: "Reading 4 files".
 *  A call that never ran is counted by how it ended, never by its verb: "Read 1 file, ran 2 commands, 1 denied". */
export function toolGroupLabel(calls: readonly GroupCall[], running = false): string {
  const counts = new Map<Kind, number>();
  const unran = new Map<Unran, number>();
  for (const call of calls) {
    const { name, word } = typeof call === "string" ? { name: call, word: undefined } : call;
    if (word) { unran.set(word, (unran.get(word) ?? 0) + 1); continue; }
    const { server, tool } = toolBaseName(name);
    const kind = (server && server !== "achilles" ? undefined : KINDS[tool]) ?? OTHER;
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  let parts = [...counts];
  if (parts.length > MOST_PARTS) {
    const kept = new Set(parts.filter(([kind]) => kind !== OTHER).sort((a, b) => b[1] - a[1]).slice(0, MOST_PARTS - 1).map(([kind]) => kind));
    const rest = parts.reduce((sum, [kind, count]) => kept.has(kind) ? sum : sum + count, 0);
    parts = [...parts.filter(([kind]) => kept.has(kind)), [REST, rest]];
  }
  // the noun is said once while it stays the same: "read 2 files, edited 1"
  const text = parts.map(([kind, count], index) => {
    const same = index > 0 && parts[index - 1]![0].noun === kind.noun;
    return `${verbForm(kind.verb, running ? "running" : "done").toLowerCase()}${kind.rest ?? ""} ${count}${same ? "" : ` ${count === 1 ? kind.noun : kind.plural}`}`;
  }).concat(UNRAN.flatMap((word) => unran.has(word) ? [`${unran.get(word)} ${word}`] : [])).join(", ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * Which tool rows group together, read by each row. The groups are found again only when the outline changes, and a row's
 * value keeps its identity while its place is the same, so a new call re-renders only its group's head. Open groups are
 * kept by member id in `open`, so a group stays open when older history adds calls at its top.
 */
export function createToolGroups(source: Source, open: Set<string>) {
  const listeners = new Set<() => void>();
  let outline: readonly OutlineItem[] | null = null;
  let rows = new Map<string, ToolGroupRow>();
  const isOpen = (members: readonly string[]) => members.some((id) => open.has(id));
  const build = () => {
    const prior = rows;
    rows = new Map();
    for (const members of findToolGroups(outline!, source.getItem)) {
      const head = members[0]!;
      const shown = isOpen(members);
      // reuse the old row object when nothing changed, so useSyncExternalStore re-renders only rows whose place changed
      const old = prior.get(head);
      const same = old?.open === shown && old.members?.length === members.length && old.members.every((id, index) => id === members[index]);
      rows.set(head, same ? old : { head, members, open: shown });
      for (const id of members.slice(1)) {
        const was = prior.get(id);
        rows.set(id, was && !was.members && was.head === head && was.open === shown ? was : { head, open: shown });
      }
    }
  };
  const current = () => {
    const items = source.getOutlineSnapshot().items;
    if (items !== outline) { outline = items; build(); }
    return rows;
  };
  let stop: (() => void) | null = null;
  return {
    row: (id: string): ToolGroupRow | undefined => current().get(id),
    subscribe(listener: () => void) {
      listeners.add(listener);
      stop ??= source.subscribeOutline(() => { for (const notify of [...listeners]) notify(); });
      return () => {
        listeners.delete(listener);
        if (!listeners.size) { stop?.(); stop = null; }
      };
    },
    toggle(head: string) {
      const members = current().get(head)?.members;
      if (!members) return;
      if (isOpen(members)) for (const id of members) open.delete(id);
      else open.add(head);
      build();
      for (const notify of [...listeners]) notify();
    },
  };
}
export type ToolGroups = ReturnType<typeof createToolGroups>;
