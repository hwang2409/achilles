import { agentStateWord } from "./doing";
import type { AgentRun } from "./reads";

const compareId = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const time = (row: AgentRun) => row.startedAt ?? -Infinity;
// newest first; two unknown start times are equal (subtracting -Infinity from itself gives NaN, which breaks a sort)
const newestFirst = (a: number, b: number) => a === b ? 0 : a < b ? 1 : -1;
export type RunBranch = { run: AgentRun; depth: number; missingParent: boolean };
// what a person looks for first in a chat's runs: one needing them, one at work, one that failed
const rankOf = (row: AgentRun) => {
  const word = agentStateWord(row);
  return word === "Needs you" ? 0 : word === "Working" ? 1 : word === "Failed" ? 2 : 3;
};
/** The rank a chat group shows at: 0 needs you, 1 working. */
export const ACTIVE_RANK = 1;
const WORDS = ["Needs you", "Working", "Paused", "Idle", "Done", "Failed", "Stopped", "Unknown"];

/** "32 agents · 31 done · 1 failed": a chat's runs counted by state word. */
export function runSummary(rows: readonly AgentRun[]) {
  const counts = new Map<string, number>();
  for (const row of rows) { const word = agentStateWord(row); counts.set(word, (counts.get(word) ?? 0) + 1); }
  return [`${rows.length} ${rows.length === 1 ? "agent" : "agents"}`, ...WORDS.flatMap((word) => counts.has(word) ? [`${counts.get(word)} ${word.toLowerCase()}`] : [])].join(" · ");
}

/**
 * A flat tree projection avoids recursive rendering of untrusted parent chains. Inside a chat, a branch whose runs need
 * the user, work, or failed comes first, then the newest; the run id breaks ties, so the order is the same on every read.
 */
export function groupAgentRuns(rows: readonly AgentRun[]) {
  const roots = new Map<string, AgentRun[]>();
  for (const row of rows) {
    const group = roots.get(row.sessionId);
    if (group) group.push(row); else roots.set(row.sessionId, [row]);
  }
  return [...roots].map(([sessionId, group]) => {
    const byId = new Map(group.map((row) => [row.runId, row]));
    // a branch ranks by its most urgent run: walk up from each run, stopping at a cycle
    const rank = new Map(group.map((row) => [row.runId, rankOf(row)]));
    for (const row of group) {
      const own = rank.get(row.runId)!;
      const seen = new Set([row.runId]);
      for (let up = row.parentRunId && byId.get(row.parentRunId); up && !seen.has(up.runId); up = up.parentRunId && byId.get(up.parentRunId)) {
        seen.add(up.runId);
        if (rank.get(up.runId)! > own) rank.set(up.runId, own);
      }
    }
    group.sort((a, b) => rank.get(a.runId)! - rank.get(b.runId)! || newestFirst(time(a), time(b)) || compareId(a.runId, b.runId));
    const children = new Map<string | null, AgentRun[]>();
    for (const row of group) {
      const list = children.get(row.parentRunId);
      if (list) list.push(row); else children.set(row.parentRunId, [row]);
    }
    const visited = new Set<string>();
    const direct: RunBranch[] = [], detached: RunBranch[] = [];
    const append = (into: RunBranch[], start: AgentRun, missingParent: boolean) => {
      const pending: RunBranch[] = [{ run: start, depth: 0, missingParent }];
      while (pending.length) {
        const node = pending.pop()!;
        if (visited.has(node.run.runId)) continue;
        visited.add(node.run.runId);
        into.push(node);
        const nested = children.get(node.run.runId) ?? [];
        for (let i = nested.length - 1; i >= 0; i--) pending.push({ run: nested[i], depth: node.depth + 1, missingParent: false });
      }
    };
    for (const row of children.get(null) ?? []) append(direct, row, false);
    for (const row of group) if (row.parentRunId !== null && !byId.has(row.parentRunId)) append(detached, row, true);
    // Invalid cycles are not direct runs either. Keep them visible under unresolved parent links.
    for (const row of group) if (!visited.has(row.runId)) append(detached, row, true);
    const newest = Math.max(...group.map(time));
    return { sessionId, direct, detached, newest, count: group.length, rank: Math.min(...rank.values()), summary: runSummary(group) };
  // chats with a run needing the user or at work first, then the newest; an old failure does not lift its chat
  }).sort((a, b) => Math.min(a.rank, ACTIVE_RANK + 1) - Math.min(b.rank, ACTIVE_RANK + 1) || newestFirst(a.newest, b.newest) || compareId(a.sessionId, b.sessionId));
}
