import { describe, expect, test } from "bun:test";
import { ZetaError } from "@fulcrum/zeta";
import { MAYBE_SENT } from "../composer/composer-machine";
import { confirmSteerDelivery, deliverChatMessage, DroppedSteerDeliveryError, trackQueuedSteer } from "./message";

describe("steer delivery confirmation", () => {
  test.each([
    { name: "delivered", status: { status: "delivered" } },
    { name: "evicted delivered", status: { status: "evicted", outcome: "delivered" } },
  ])("confirms $name", async ({ status }) => {
    const client = { request: async () => status };
    const result = await confirmSteerDelivery(client as never, "initial");
    expect(result).toBe("initial");
  });

  test.each([
    { name: "dropped", status: { status: "dropped" } },
    { name: "evicted dropped", status: { status: "evicted", outcome: "dropped" } },
  ])("reports a dropped steer when $name", async ({ status }) => {
    const client = { request: async () => status };
    await expect(confirmSteerDelivery(client as never, "initial")).rejects.toThrow("dropped this message");
  });

  test.each([
    { name: "unknown", statuses: [{ status: "unknown" }], error: "unknown" },
    { name: "evicted without outcome", statuses: [{ status: "evicted" }], error: "evicted" },
  ])("keeps the draft on $name", async ({ statuses, error }) => {
    const client = { request: async () => statuses[0] };
    await expect(confirmSteerDelivery(client as never, "initial")).rejects.toThrow(error);
  });

  test("keeps the draft when a status request times out", async () => {
    let timeoutMs = 0;
    const client = { request: async (_method: string, _params: unknown, options?: { timeoutMs?: number }) => {
      timeoutMs = options?.timeoutMs ?? 0;
      throw new Error("request timed out");
    }};
    await expect(confirmSteerDelivery(client as never, "initial")).rejects.toThrow("timed out");
    expect(timeoutMs).toBeGreaterThan(0);
  });
});

const ok = { accepted: true };
const droppedCopy = { accepted: false, duplicate: true, status: "dropped" };
const evicted = (outcome: string) => Object.assign(new Error("delivery id already used"), { code: -32010, data: { outcome } });
const refused = (code: number) => Object.assign(new Error(`refused ${code}`), { code });

describe("message delivery tracking", () => {
  test.each([
    { name: "send", steer: false, replies: [ok], log: ["track:d1", "send:d1"] },
    { name: "steer", steer: true, replies: [ok, { status: "delivered" }], log: ["track:d1", "steer:d1", "delivery_status:d1"], accepted: 1 },
    // the chat moves up in Recent only for a message zeta keeps: not for a steer its turn ended unread whose resend is refused
    { name: "steer dropped at turn end, its resend refused", steer: true, replies: [ok, { status: "dropped" }, refused(-32004)], drop: "turn_end", log: ["track:d1", "steer:d1", "delivery_status:d1", "track:fresh", "send:fresh"], error: "the turn ended before zeta read it.", accepted: 0 },
    { name: "send refused while a turn runs, retried as steer", steer: false, replies: [refused(-32004), ok, { status: "delivered" }], log: ["track:d1", "send:d1", "steer:d1", "delivery_status:d1"] },
    { name: "steer refused with no turn, retried as send", steer: true, replies: [refused(-32005), ok], log: ["track:d1", "steer:d1", "send:d1"] },
    // no answer from zeta: it may hold the text, so the row says so and nothing goes out again by itself
    { name: "network error on the first request", steer: false, replies: [new Error("socket closed")], log: ["track:d1", "send:d1"], error: MAYBE_SENT },
    { name: "socket closed before zeta's answer (a close code is not zeta's answer)", steer: false, replies: [new ZetaError("closed", 1006)], log: ["track:d1", "send:d1"], error: MAYBE_SENT },
    { name: "request timed out", steer: false, replies: [new Error("request timed out")], log: ["track:d1", "send:d1"], error: MAYBE_SENT },
    { name: "steer status read timed out", steer: true, replies: [ok, new Error("request timed out")], log: ["track:d1", "steer:d1", "delivery_status:d1"], error: MAYBE_SENT },
    { name: "send refused, its steer too as the turn ended: sent", steer: false, replies: [refused(-32004), refused(-32005), ok], log: ["track:d1", "send:d1", "steer:d1", "send:d1"] },
    { name: "turns keep starting and ending: three switches, then zeta's refusal", steer: false, replies: [refused(-32004), refused(-32005), refused(-32004), refused(-32005)], log: ["track:d1", "send:d1", "steer:d1", "send:d1", "steer:d1"], error: "refused -32005" },
    { name: "reused id zeta still holds", steer: false, replies: [{ accepted: true, duplicate: true }], log: ["track:d1", "send:d1"] },
    { name: "reused id zeta dropped: one send with a fresh id", steer: false, replies: [droppedCopy, ok], log: ["track:d1", "send:d1", "track:fresh", "send:fresh"] },
    { name: "reused steer id zeta dropped: one steer with a fresh id", steer: true, replies: [droppedCopy, ok, { status: "delivered" }], log: ["track:d1", "steer:d1", "track:fresh", "steer:fresh", "delivery_status:fresh"] },
    { name: "fresh id answered as dropped too: shown, not retried again", steer: false, replies: [droppedCopy, droppedCopy], log: ["track:d1", "send:d1", "track:fresh", "send:fresh"], error: "zeta dropped this message" },
    { name: "reused id zeta took, then forgot (-32010, delivered)", steer: false, replies: [evicted("delivered")], log: ["track:d1", "send:d1"] },
    { name: "reused id zeta holds, then forgot (-32010, queued)", steer: false, replies: [evicted("queued")], log: ["track:d1", "send:d1"] },
    { name: "reused id zeta forgot with an outcome it does not name (-32010, unknown): shown as maybe sent, never resent", steer: false, replies: [evicted("unknown")], log: ["track:d1", "send:d1"], error: MAYBE_SENT },
    { name: "reused id zeta dropped, then forgot (-32010, dropped): one send with a fresh id", steer: false, replies: [evicted("dropped"), ok], log: ["track:d1", "send:d1", "track:fresh", "send:fresh"] },
    // fulcrum rejects every pending request with zeta's id-less output-overflow error (-32011): not an answer to this send
    { name: "output overflow broadcast before zeta's answer (-32011)", steer: false, replies: [refused(-32011)], log: ["track:d1", "send:d1"], error: MAYBE_SENT },
    { name: "output overflow broadcast while the steer status is read (-32011)", steer: true, replies: [ok, refused(-32011)], log: ["track:d1", "steer:d1", "delivery_status:d1"], error: MAYBE_SENT },
    { name: "a reply zeta never sends: shown, never a confirm", steer: false, replies: [{ accepted: false, status: "later" }], log: ["track:d1", "send:d1"], error: "zeta did not accept this message" },
  ] as Array<{ name: string; steer: boolean; replies: unknown[]; log: string[]; error?: string; drop?: string; accepted?: number }>)("tracks the id once, before the first request: $name", async ({ steer, replies, log: expected, error, drop, accepted }) => {
    const log: string[] = [];
    const client = { request: async (method: string, params: { delivery_id: string }) => {
      log.push(`${method}:${params.delivery_id === "d1" ? "d1" : "fresh"}`);
      const reply = replies.shift();
      if (reply instanceof Error) throw reply;
      return reply;
    }};
    let recorded = 0;
    const delivery = deliverChatMessage(client as never, "s1", "hi", "d1", steer, (id) => log.push(`track:${id === "d1" ? "d1" : "fresh"}`), async () => drop, () => { recorded += 1; });
    if (error) await expect(delivery).rejects.toThrow(error);
    else await delivery;
    expect(log).toEqual(expected);
    if (accepted !== undefined) expect(recorded, "times the chat was recorded as messaged").toBe(accepted);
  });

  test.each([
    { name: "resolves", outcome: async () => "steer" },
    { name: "rejects with a network error", outcome: async () => { throw new Error("socket closed"); } },
    { name: "rejects with a second refusal", outcome: async () => { throw refused(-32005); } },
    { name: "rejects with a dropped steer", outcome: async () => { throw new DroppedSteerDeliveryError("dropped"); } },
  ])("the queued id leaves the set when the send $name", async ({ outcome }) => {
    const queued = new Set<string>();
    let whileSending: string[] = [];
    const result = trackQueuedSteer(async (track) => {
      track("d1");
      whileSending = [...queued];
      return outcome();
    }, (id) => queued.add(id), (id) => queued.delete(id));
    await result.catch(() => {});
    expect(whileSending).toEqual(["d1"]);
    expect([...queued]).toEqual([]);
  });
});
