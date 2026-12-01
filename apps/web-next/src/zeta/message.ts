import { ZetaError, type SessionLease, type ZetaClient } from "@fulcrum/zeta";
import { MAYBE_SENT, SendRefused } from "../composer/composer-machine";
import type { ComposerImage } from "../composer/images";

type DeliveryStatus = { status: "queued" | "delivered" | "dropped" | "evicted" | "unknown"; outcome?: "queued" | "delivered" | "dropped" };

// zeta (>= 5c517d85) settles every accepted steer as delivered or dropped; one sent while the final reply streams
// starts the next turn. The one automatic resend is a steer its turn ended without reading (see `deliverChatMessage`).
export class DroppedSteerDeliveryError extends Error {}

export const TURN_ENDED_UNREAD = "the turn ended before zeta read it.";
export class TurnEndedUnreadError extends SendRefused {}
// drops that mean "the turn ended before zeta read it": `turn_end`, and `disconnect` while this connection still answers
// (zeta found no controller to start the next turn). A stop, a clear, a failed turn, or a restart is never resent.
const UNREAD_DROPS = new Set(["turn_end", "disconnect"]);
// the user's Stop dropped the steer: an expected end, not a failed send. The transcript shows it as "not delivered", so the
// composer lets it go ("stopped") and the messages behind it send.
const STOPPED = "abort";

const TURN_RUNNING = -32004;
const NO_TURN = -32005;
const MAX_SWITCHES = 3;
const ID_EVICTED = -32010;
// zeta sends it with no request id; fulcrum rejects every pending request with it
const OUTPUT_OVERFLOW = -32011;
const errorCode = (error: unknown) => (error as { code?: unknown } | null)?.code;

export async function deliverChatMessage(
  client: Pick<ZetaClient, "request">,
  sessionId: string,
  text: string,
  deliveryId: string,
  steer: boolean,
  track: (id: string) => void,
  dropReason: (deliveryId: string) => Promise<string | undefined>,
  // zeta keeps the message: a send accepted, a steer delivered
  onAccepted: () => void = () => {},
  // sent with the text as one `send_images` (never a steer): a resend carries the same images
  images?: ComposerImage[],
): Promise<"send" | "steer" | "stopped"> {
  // the delivery id is the message's intent: a resend with a fresh id takes over its row instead of adding one
  const intent = deliveryId;
  try {
    return await deliverOnce(client, sessionId, text, deliveryId, steer, track, intent, onAccepted, images);
  } catch (error) {
    if (error instanceof DroppedSteerDeliveryError) {
      const reason = await dropReason(deliveryId) ?? "";
      if (UNREAD_DROPS.has(reason)) return await sendUnreadSteer(client, sessionId, text, track, intent);
      if (reason === STOPPED) return "stopped";
    }
    const outcome = classify(error);
    if (outcome === "sent") return steer ? "steer" : "send";
    if (outcome !== "resend") throw outcome === "maybe" ? new Error(MAYBE_SENT) : refusal(error);
  }
  try {
    return await deliverOnce(client, sessionId, text, crypto.randomUUID(), steer, track, intent, onAccepted, images);
  } catch (error) {
    // the one resend: zeta's answer is shown and nothing goes out again by itself
    throw classify(error) === "rethrow" || error instanceof DroppedDuplicateError ? refusal(error) : new Error(MAYBE_SENT);
  }
}

// a dropped steer was never read, so zeta holds nothing: one `send` with a fresh id starts the turn that carries it.
// If zeta refuses (another turn already started), the row stays unsent with the true reason and its retry.
async function sendUnreadSteer(client: Pick<ZetaClient, "request">, sessionId: string, text: string, track: (id: string) => void, intent: string): Promise<"send"> {
  const deliveryId = crypto.randomUUID();
  track(deliveryId);
  try {
    accepted(await client.request("send", { session_id: sessionId, text, delivery_id: deliveryId }, { intent }));
    return "send";
  } catch (error) {
    if (classify(error) !== "rethrow") throw new Error(MAYBE_SENT);
    if (errorCode(error) === TURN_RUNNING) throw new TurnEndedUnreadError(TURN_ENDED_UNREAD, { cause: error });
    throw refusal(error);
  }
}

// zeta names a drop's reason only in its live `delivery_status` event, which the poll's answer can overtake: wait briefly
export function steerDropReason(store: SessionLease["store"], deliveryId: string, waitMs = 1_000): Promise<string | undefined> {
  const read = () => {
    for (const { id } of store.getState().outline) {
      const item = store.getItem(id);
      if (item?.type === "user" && item.event.type === "user_message" && item.event.delivery_id === deliveryId) return item.event.delivery_reason;
    }
  };
  return new Promise((resolve) => {
    const known = read();
    if (known !== undefined) return resolve(known);
    const done = (reason: string | undefined) => { clearTimeout(timer); unsubscribe(); resolve(reason); };
    const timer = setTimeout(() => done(undefined), waitMs);
    const unsubscribe = store.subscribe(() => { const reason = read(); if (reason !== undefined) done(reason); });
  });
}

// zeta's answer, so the row's composer knows zeta holds nothing under the refused id
const refusal = (error: unknown) => new SendRefused(error instanceof Error ? error.message : String(error), { cause: error });

/**
 * What a failed delivery means:
 * - "sent": a reused id zeta took and then forgot (-32010 queued/delivered): it holds the text.
 * - "resend": zeta dropped the reused id (terminal, never delivered): it holds nothing, so one send with a fresh id.
 * - "maybe": no answer from zeta (a timeout, a closed socket, an id-less error fulcrum rejects every pending request
 *   with, an id forgotten without a known outcome): it may hold the text, so the row says so and is never resent.
 * - "rethrow": zeta answered with a refusal (a drop, an error code, a reply it never sends): it holds nothing new.
 */
function classify(error: unknown): "sent" | "resend" | "maybe" | "rethrow" {
  if (error instanceof DroppedDuplicateError) return "resend";
  if (error instanceof DroppedSteerDeliveryError || error instanceof RefusedError) return "rethrow";
  const code = errorCode(error);
  if (code === ID_EVICTED) {
    const outcome = (error as { data?: { outcome?: unknown } }).data?.outcome;
    return outcome === "queued" || outcome === "delivered" ? "sent" : outcome === "dropped" ? "resend" : "maybe";
  }
  // a ZetaError's code is the websocket close code, not zeta's answer
  return typeof code === "number" && code !== OUTPUT_OVERFLOW && !(error instanceof ZetaError) ? "rethrow" : "maybe";
}

async function deliverOnce(
  client: Pick<ZetaClient, "request">,
  sessionId: string,
  text: string,
  deliveryId: string,
  steer: boolean,
  track: (id: string) => void,
  intent: string,
  onAccepted: () => void,
  images?: ComposerImage[],
): Promise<"send" | "steer"> {
  // tracked before the request: zeta echoes an accepted message before it answers
  track(deliveryId);
  // images start a turn or are refused: there is no steer to fall back to
  if (images) {
    accepted(await client.request("send_images", { session_id: sessionId, text, images, delivery_id: deliveryId }, { intent }));
    onAccepted();
    return "send";
  }
  let used: "send" | "steer" = steer ? "steer" : "send";
  // zeta serve-protocol: "A `send` that arrives right after `turn_end` either starts the turn that carries the steer,
  // or gets `-32004` because that turn has already started; the client should then retry the text as a `steer`."
  // A turn can also end between the two (-32005 for the steer). A refused request records no delivery ID, so each
  // switch reuses it; turns that keep starting and ending under it stop after MAX_SWITCHES and show zeta's refusal.
  for (let switches = 0; ; switches++) {
    try {
      accepted(await client.request(used, { session_id: sessionId, text, delivery_id: deliveryId }, { intent }));
      break;
    } catch (error) {
      if (error instanceof DroppedDuplicateError || switches >= MAX_SWITCHES || errorCode(error) !== (used === "steer" ? NO_TURN : TURN_RUNNING)) throw error;
      used = used === "steer" ? "send" : "steer";
    }
  }
  if (used === "steer") await confirmSteerDelivery(client, deliveryId);
  onAccepted();
  return used;
}

class RefusedError extends Error {}
class DroppedDuplicateError extends RefusedError {}

// zeta (delivery.py `_duplicate`) answers a new or reused id with `accepted: true` (a reused id it holds, queued or
// delivered, adds `duplicate: true`), and a reused id it dropped with `{ accepted: false, duplicate: true, status: "dropped" }`
function accepted(result: unknown) {
  const reply = (result ?? {}) as { accepted?: unknown; duplicate?: unknown; status?: unknown };
  if (reply.accepted === true) return;
  if (reply.accepted === false && reply.duplicate === true && reply.status === "dropped") throw new DroppedDuplicateError("zeta dropped this message before reading it.");
  throw new RefusedError(`zeta did not accept this message (${JSON.stringify(result) ?? "no reply"}).`);
}

// marks a steer as queued from the moment its delivery id is tracked until the send settles (resolve or reject);
// zeta has no live "delivered" event, so this settle is the only thing that un-hides the delivered steer
export async function trackQueuedSteer<T>(
  send: (track: (id: string) => void) => Promise<T>,
  add: (id: string) => void,
  remove: (id: string) => void,
): Promise<T> {
  const tracked: string[] = [];
  try {
    return await send((id) => { tracked.push(id); add(id); });
  } finally {
    for (const id of tracked) remove(id);
  }
}

export async function confirmSteerDelivery(
  client: Pick<ZetaClient, "request">,
  deliveryId: string,
): Promise<string> {
  for (;;) {
    const result: unknown = await client.request("delivery_status", { delivery_id: deliveryId }, { timeoutMs: 1_000 });
    if (!result || typeof result !== "object") throw new Error("invalid steer delivery status");
    const status = result as DeliveryStatus;
    const outcome = status.status === "evicted" ? status.outcome : status.status;
    if (outcome === "delivered") return deliveryId;
    if (outcome === "dropped") throw new DroppedSteerDeliveryError("zeta dropped this message before reading it.");
    if (outcome !== "queued") throw new Error(`steer delivery status: ${status.status}`);
    // a steer waits for the next model step, which can follow a long tool run or an approval
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}
