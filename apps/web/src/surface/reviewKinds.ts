// every review that locks while its write is in flight: its level, where the user checks the outcome when the review cannot
// confirm it, and how long the review waits for its operation before it unlocks with that message. each wait is the longest
// path the caller's own request limits allow (a takeover of control is 20 s: a 15 s hello and a 5 s project_init), plus a
// margin; a reply the caller would still accept is never cut off. a new review adds its kind here, so the table test covers it

// popup, takeover 20 s, then login_start 20 s. the user's own sign-in after that is the Accounts status's wait, not the review's
// `destructive` marks a review that commits with the danger Button.
const SIGN_IN = { waitMs: 45_000, waiting: "Opening sign-in…" } as const;
export const REVIEW_KINDS = {
  accountLogin: { level: 2, where: "Accounts", ...SIGN_IN },
  authLogin: { level: 2, where: "Accounts", ...SIGN_IN },
  // login_cancel 20 s, then a 20 s catalog read
  accountLoginCancel: { level: 1, where: "Accounts", waitMs: 45_000, destructive: true },
  // three 5 s reads, the 5 s switch, then a settle of up to 30 s
  accountSwitch: { level: 2, where: "the account shown in this chat", waitMs: 55_000 },
  // takeover 20 s, then one 16 s limit over the reads and the write
  agentsCancel: { level: 2, where: "the Agents list", waitMs: 40_000, destructive: true },
  agentsSpawn: { level: 2, where: "the Agents list", waitMs: 40_000 },
  // takeover 20 s, up to 4 writes of 5 s with 3.5 s of backoff, a 5 s refresh
  mcpAdd: { level: 2, where: "Connections", waitMs: 55_000 },
  mcpChange: { level: 2, where: "Connections", waitMs: 55_000 },
  mcpRemove: { level: 2, where: "Connections", waitMs: 55_000, destructive: true },
  mcpEnabled: { level: 1, where: "Connections", waitMs: 55_000 },
  // takeover 20 s, a 5 s check, the 20 s request, a status settle of up to 23 s, a 5 s refresh
  mcpAuth: { level: 2, where: "Connections", waitMs: 75_000 },
  mcpAuthLogout: { level: 2, where: "Connections", waitMs: 75_000, destructive: true },
  // takeover 20 s, the 20 s cancel, a status settle of up to 23 s
  mcpAuthCancel: { level: 1, where: "Connections", waitMs: 65_000, destructive: true },
  // takeover 20 s, a 5 s check, then zeta's own 300 s test deadline and a 5 s close
  mcpTest: { level: 2, where: "Connections", waitMs: 330_000 },
  // up to 4 writes of 10 s with 3.5 s of backoff, and a 10 s re-read
  memory: { level: 2, where: "the project's memory", waitMs: 55_000 },
  // takeover 20 s; the update itself has no limit of its own, so 10 s for it, like the other single writes
  telemetryOff: { level: 1, where: "Settings", waitMs: 30_000 },
  telemetryOn: { level: 2, where: "Settings", waitMs: 30_000 },
} as const satisfies Record<string, { level: 1 | 2; where: string; waitMs: number; waiting?: string; destructive?: true }>;
type Kinds = typeof REVIEW_KINDS;
export type ReviewKind<L extends 1 | 2 = 1 | 2> = { [K in keyof Kinds]: Kinds[K]["level"] extends L ? K : never }[keyof Kinds];
export const kindOf = (kind: keyof Kinds): { where: string; waitMs: number; waiting?: string; destructive?: true } => REVIEW_KINDS[kind];
