import type { ZetaClient } from "@fulcrum/zeta";
import { createWriteForms } from "../writeForms";
import { supportsFeature, supportsRequest } from "../zeta/connection";
import { canAcceptMemory, isMemoryDigest, isMemoryId, readMemory, readMemoryRevision, type MemoryKind, type MemoryRow } from "./reads";

const FEATURE = "project_writes_v1";
const METHOD = "project_memory_update";
export const memoryWriteAccess = (client: ZetaClient, controller: boolean) =>
  supportsFeature(client, FEATURE) && (!controller || supportsRequest(client, METHOD));
export const MAX_RESOLVE = 64;
const BACKOFF = [500, 1_000, 2_000];
const TIMEOUT = 10_000;
const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  const abort = () => { clearTimeout(timer); reject(signal.reason); };
  const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, ms);
  if (signal.aborted) abort(); else signal.addEventListener("abort", abort, { once: true });
});

export type MemoryAction = "accept" | "resolve" | "undo";
// `done`: what the change did in plain words ("resolved 3 decisions"), for the undo review
export type MemoryReceipt = { action: "accept" | "resolve"; versionId: string; revision: string; ids: readonly string[]; done: string };
type Mutation = { format: 2 } & ({ op: "accept" | "undo"; target: string } | { op: "resolve"; entry_ids: readonly string[] });
export type MemoryAttempt = Readonly<{ projectId: string; projectName: string; revision: string; mutation: Mutation;
  rows: readonly Readonly<MemoryRow>[]; prior?: MemoryReceipt }>;
export type MemoryOutcome =
  | { status: "committed"; message: string; receipt?: MemoryReceipt }
  | { status: "changed" | "refused" | "not-applied" | "unverified"; message: string; refresh?: boolean }
  | { status: "unknown" };
export const CHANGED = "The notes changed elsewhere first. Your change was not saved. Check the refreshed list and try again.";
const UNAVAILABLE = "This zeta cannot change notes. Update zeta to use this.";
const NOT_SENT = { status: "refused", message: "This page could not send the change. Nothing was sent. Reload the page and try again." } as const;
const UNKNOWN = { status: "unknown" } as const;
const refused = (message: string, refresh = false): MemoryOutcome => ({ status: "refused", message, refresh });
const rpc = (error: unknown) => error as { code?: unknown; data?: { reason?: unknown } } | null;
const options = (signal?: AbortSignal) => ({ signal, timeoutMs: TIMEOUT });

function mapError(error: unknown): MemoryOutcome | null {
  const value = rpc(error);
  switch (value?.code) {
    case -32009: return { status: "changed", message: CHANGED, refresh: true };
    case -32602:
      switch (value.data?.reason) {
        case "secret_refused": return refused("Zeta did not save this: the selected notes look like they hold a secret, such as a key or password. Nothing changed.");
        // zeta sends one reason for an unknown note, an empty undo history and a zeta started from an agent's shell
        case "operation_rejected": return refused("Zeta did not apply this change, so nothing changed. The list is refreshed: check it and try again. If it keeps failing, restart zeta from a terminal.", true);
        case "project_not_found": return refused("Zeta no longer has this project. Nothing changed. Go back to all projects.", true);
        default: return refused("Zeta did not accept this change. Nothing changed. Refresh the page and try again.");
      }
    case -32004: return refused("Another zeta is saving notes for this project. Nothing changed. Try again in a moment.");
    case -32008: return refused("This tab is read-only. Take control to change notes.");
    case -32003: return refused("Zeta has no open chat. Nothing changed. Open a chat, then try again.");
    case -32005: return refused("Zeta cannot read this project's notes right now. Nothing changed. Refresh the project.");
    case -32000: return refused("Zeta could not read this project's saved notes. Nothing changed. Run `zeta project show` in a terminal to check them.");
    case -32601: return refused(UNAVAILABLE);
    default: return null;
  }
}

const NOUNS: Record<MemoryKind, readonly [string, string]> = {
  brief: ["About note", "About notes"], decision: ["decision", "decisions"], state: ["current state note", "current state notes"],
  backlog: ["to-do item", "to-do items"], changelog: ["history note", "history notes"], legacy: ["document", "documents"],
};
/** The plain name for these rows: one kind names itself ("3 decisions"), mixed kinds are "notes". */
export function noteNoun(rows: readonly Pick<MemoryRow, "kind">[]) {
  const [one, many] = rows.length && rows.every(({ kind }) => kind === rows[0]!.kind) ? NOUNS[rows[0]!.kind] : ["note", "notes"];
  return rows.length === 1 ? one : many;
}
export const countNotes = (rows: readonly Pick<MemoryRow, "kind">[]) => `${rows.length} ${noteNoun(rows)}`;
const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

function mutationFor(action: MemoryAction, rows: readonly MemoryRow[], prior?: MemoryReceipt): Mutation | null {
  if (action === "undo") return prior && isMemoryId(prior.versionId) ? { format: 2, op: action, target: prior.versionId } : null;
  const ids = rows.map(({ id }) => id);
  if (!ids.every(isMemoryId) || new Set(ids).size !== ids.length) return null;
  if (action === "accept") return ids.length === 1 && canAcceptMemory(rows[0]!) ? { format: 2, op: action, target: ids[0]! } : null;
  return ids.length > 0 && ids.length <= MAX_RESOLVE ? { format: 2, op: action, entry_ids: ids } : null;
}

function success(result: unknown, sent: MemoryAttempt): MemoryOutcome | null {
  const value = result as { revision?: unknown; data?: { format?: unknown; version_id?: unknown } } | null;
  if (!isMemoryDigest(value?.revision) || value.data?.format !== 2 || !isMemoryId(value.data.version_id)) return null;
  const action = sent.mutation.op;
  const done = action === "undo" ? "undid the change" : `${action === "accept" ? "accepted" : "resolved"} ${countNotes(sent.rows)}`;
  return { status: "committed", message: `${sentence(done)}. Running chats see it at their next message.`,
    ...(action === "undo" ? {} : { receipt: { action, versionId: value.data.version_id, revision: value.revision, ids: sent.rows.map(({ id }) => id), done } }) };
}

/** The router supplies only a live controller with the negotiated write method. Reads and retries stop on close; a sent request is not aborted. */
export function createMemoryWriter(live: () => ZetaClient | null, wait = sleep, afterClose?: (outcome: MemoryOutcome, sent: MemoryAttempt) => void) {
  const { run, ...forms } = createWriteForms<MemoryOutcome, MemoryAttempt>({
    inProgress: refused("Another change to these notes is still saving. Nothing was sent. Wait for it, then try again."), unexpected: NOT_SENT, afterClose,
  });

  const uncertain = new WeakSet<MemoryAttempt>();
  const sentAttempts = new WeakSet<MemoryAttempt>();

  async function prepare(projectId: string, projectName: string, action: MemoryAction, selected: readonly MemoryRow[], prior?: MemoryReceipt) {
    const rows = selected.map((row) => ({ ...row }));
    const mutation = mutationFor(action, rows, prior);
    if (!mutation) return { problem: "Select notes that are still in use, then try again." };
    const client = live();
    if (!client) return { problem: UNAVAILABLE };
    try {
      const { digest } = await readMemoryRevision(client, projectId, options());
      if (action === "undo" && digest !== prior!.revision) return { problem: CHANGED, refresh: true };
      return { sent: { projectId, projectName, revision: digest, mutation, rows, prior } satisfies MemoryAttempt };
    } catch {
      return { problem: "Could not read the current notes. Nothing was sent. Check the refreshed list and try again.", refresh: true };
    }
  }

  async function execute(sent: MemoryAttempt, signal: AbortSignal): Promise<MemoryOutcome | null> {
    const { projectId, revision, mutation } = sent;
    const params = { project_id: projectId, revision, mutation };
    for (let attempt = 0; !signal.aborted; attempt++) {
      const client = live();
      if (!client) return refused("This tab is not in control of zeta. Nothing was sent. Take control, then try again.");
      try {
        return success(await client.request(METHOD, params, options()), sent) ?? UNKNOWN;
      } catch (error) {
        if (rpc(error)?.code === -32004 && attempt < BACKOFF.length) {
          try { await wait(BACKOFF[attempt]!, signal); continue; } catch { return null; }
        }
        const outcome = mapError(error);
        if (outcome?.status === "changed" && !signal.aborted) {
          // Still in the same control episode. The view refreshes its own pages before another review.
          try { await readMemoryRevision(live() ?? client, projectId, options(signal)); } catch { /* a format change can make this unreadable */ }
        }
        return outcome ?? UNKNOWN;
      }
    }
    return null;
  }

  async function check(sent: MemoryAttempt, signal: AbortSignal): Promise<MemoryOutcome> {
    const client = live();
    if (!client) return UNKNOWN;
    const { projectId, revision, mutation } = sent;
    const unverified: MemoryOutcome = { status: "unverified", refresh: true, message: mutation.op === "undo"
      ? "Could not confirm that the undo finished. Check the notes before you change anything else."
      : "Could not confirm the result. Check the notes before you change anything else." };
    if (mutation.op === "undo") return unverified;
    try {
      const before = await readMemoryRevision(client, projectId, options(signal));
      const rows = new Map<string, MemoryRow>();
      const ids = mutation.op === "resolve" ? mutation.entry_ids : [mutation.target];
      let cursor: string | null = null;
      // Absence needs a complete, stable scan. An unusually large or shifting project stays unverified.
      for (let n = 0; n < 20; n++) {
        const page = await readMemory(client, projectId, cursor, options(signal));
        if (page.oldFormat) return unverified;
        for (const row of page.rows) if (ids.includes(row.id)) rows.set(row.id, row);
        cursor = page.nextCursor;
        if (cursor === null || rows.size === ids.length) break;
      }
      const after = await readMemoryRevision(client, projectId, options(signal));
      if (before.digest !== after.digest || before.versionId !== after.versionId) return unverified;
      const matches = mutation.op === "accept" ? rows.get(mutation.target)?.accepted === true : cursor === null && rows.size === 0;
      if (matches) return { status: "committed", message: "Saved. The notes now match this change." };
      const unchanged = mutation.op === "accept" ? rows.get(mutation.target)?.accepted === false : rows.size === ids.length;
      if (after.digest === revision && unchanged) return { status: "not-applied", message: "Zeta did not save this change. Check the notes and try again.", refresh: true };
    } catch { /* a partial read proves nothing */ }
    return unverified;
  }

  return { ...forms, prepare,
    execute: (form: string, sent: MemoryAttempt) => run(form, sent.projectId, JSON.stringify([sent.mutation, sent.revision]), sent, async (signal) => {
      if (sentAttempts.has(sent)) return uncertain.has(sent) ? UNKNOWN : NOT_SENT;
      sentAttempts.add(sent);
      const outcome = await execute(sent, signal);
      if (outcome?.status === "unknown") uncertain.add(sent);
      return outcome;
    }),
    checkResult: (form: string, sent: MemoryAttempt) => run(form, sent.projectId, JSON.stringify(["check", sent.mutation, sent.revision]), sent, async (signal) => {
      if (!uncertain.has(sent)) return NOT_SENT;
      const outcome = await check(sent, signal);
      if (outcome.status !== "unknown") uncertain.delete(sent);
      return outcome;
    }),
  };
}
export type MemoryWriter = ReturnType<typeof createMemoryWriter>;
