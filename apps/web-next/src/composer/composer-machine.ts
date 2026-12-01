import { imageLimitError, type ComposerImage } from "./images";

/** `waiting`: the chat opens; Enter queues the message, and it goes out once the chat takes writes */
export type ComposerState = "idle" | "running" | "steerable" | "waiting" | "read-only";

export type ComposerError = { kind: "submit" | "stop"; text: string };
/**
 * A submitted message. It left the box on Enter and goes out in order; `tries` counts failed sends; `failed` is only the
 * text the row shows. `held`: zeta may hold this text under this delivery id. It is set when a send with that id may reach
 * zeta (`track`) and cleared only by zeta's own answer about the id (the row goes once zeta takes it; a refusal of a fresh
 * id). While it is set the row has no edit (Enter would send the text again with a new id), a retry reuses the id, and a
 * page load keeps it. A later failure that is not zeta's answer (no socket, page tools refreshing, a timeout) keeps it.
 */
export type QueuedMessage = { id: number; text: string; images?: ComposerImage[]; failed?: string; tries?: number; held?: string };
/** `deliveryId` is tracked once the request goes out; `reused`: the `held` id this send went out with; `echoed` once
 * zeta's transcript shows that prompt */
type Send = { attempt: number; id: number; steer: boolean; deliveryId?: string; reused?: string; echoed?: boolean };

/** zeta answered the send with a refusal: it holds nothing under the id it refused */
export class SendRefused extends Error {}

/** a row that left for zeta with no answer (the page unloaded, the socket closed, zeta forgot the id): the chat's
 * transcript says if zeta took it, and a retry reuses its delivery id, so zeta keeps one copy. The row, the header, and
 * the status line all say this one thing. */
export const MAYBE_SENT_LABEL = "maybe not sent";
export const MAYBE_SENT_HINT = "retry is safe: it will not send twice";
export const MAYBE_SENT = `${MAYBE_SENT_LABEL}. ${MAYBE_SENT_HINT}`;

/** shortcut: a fixed cap keeps a stuck chat from collecting messages without end; make it a setting if anyone hits it */
export const QUEUE_LIMIT = 20;

export type ComposerModel = {
  state: ComposerState;
  /** always the next new message; a submitted message never comes back here unless the user asks (edit) */
  draft: string;
  /** the images that go with the next new message */
  images: ComposerImage[];
  sending: boolean;
  stopping: boolean;
  /** first in, first out; the head is in flight when `send.id` names it */
  queue: QueuedMessage[];
  /** a failed head was put back in the box: the rows behind it wait for the next Enter (the box text, if any, goes first) */
  held?: boolean;
  error?: ComposerError;
  send?: Send;
  nextAttempt: number;
  nextQueueId: number;
};

export type ComposerEffect =
  /** `deliveryId`: a retried `held` row goes out with its old id, so zeta drops a copy it already took */
  | { type: "submit"; attempt: number; text: string; steer: boolean; images?: ComposerImage[]; deliveryId?: string }
  | { type: "stop" };

export type ComposerEvent =
  | { type: "state"; state: ComposerState }
  | { type: "edit"; draft: string }
  | { type: "add-images"; images: ComposerImage[] }
  | { type: "remove-image"; index: number }
  /** a paste or drop the box cannot take: why, and nothing is added */
  | { type: "image-error"; message: string }
  | { type: "submit"; turnRunning: boolean }
  | { type: "next"; turnRunning: boolean }
  | { type: "track"; attempt: number; deliveryId: string }
  | { type: "echo"; deliveryId: string }
  | { type: "confirm"; attempt: number }
  /** `refused`: the failure is zeta's refusal of the send (a `SendRefused`), not a failure to reach zeta or hear back */
  | { type: "reject"; attempt: number; message: string; refused: boolean }
  | { type: "settle"; attempt: number }
  | { type: "retry"; id: number }
  | { type: "restore"; id: number }
  | { type: "cancel"; id: number }
  | { type: "cancel-last" }
  | { type: "stop" }
  | { type: "stop-reject"; message: string }
  | { type: "stop-settle" };

export type ComposerTransition = { model: ComposerModel; effect?: ComposerEffect };

/** `rows`: unsent messages an earlier page load kept; `held` names the send a kept row may have made */
export function createComposerModel(draft: string, state: ComposerState, rows: Omit<QueuedMessage, "id">[] = []): ComposerModel {
  return { state, draft, images: [], sending: false, stopping: false, queue: rows.map((row, index) => ({ ...row, id: index + 1 })), nextAttempt: 1, nextQueueId: rows.length + 1 };
}

const canSend = (state: ComposerState) => state === "idle" || state === "steerable";
const busy = (model: ComposerModel) => model.sending || model.queue.length > 0;

/** What Enter does now: send the box, queue it behind other messages, or nothing. On an empty box it lets held rows go. */
export function submitAction(model: ComposerModel): "send" | "queue" | null {
  if (!canSend(model.state) && model.state !== "waiting") return null;
  if (!model.draft.trim() && !model.images.length) return model.held && model.queue.length ? "queue" : null;
  return busy(model) || model.state === "waiting" ? "queue" : "send";
}

/** The in-flight message, if any. */
export const inFlight = (model: ComposerModel) => model.sending ? model.queue.find((item) => item.id === model.send?.id) : undefined;

/** The rows to show: the in-flight message leaves the list once the transcript shows it, so it never shows twice. */
export const shownQueue = (model: ComposerModel) => model.send?.echoed ? model.queue.filter((item) => item !== inFlight(model)) : model.queue;

/** What the header shows for this composer: it counts only the rows that are not in flight (an in-flight steer is "next step").
 * `held`: the failed head is maybe sent, not "not sent". */
export function composerActivity(model: ComposerModel): { sending: boolean; queued: number; failed: boolean; held: boolean } {
  const waiting = model.queue.filter((item) => item !== inFlight(model) && !item.failed).length;
  const head = model.queue[0];
  return { sending: Boolean(inFlight(model)), queued: waiting, failed: Boolean(head?.failed), held: Boolean(head?.failed && head.held) };
}

/** The one status line the composer shows, and whether it is a problem. */
export function composerStatus(model: ComposerModel): { text: string; problem?: true } {
  if (model.error) return { text: model.error.text, problem: true };
  if (model.stopping) return { text: "stopping" };
  if (model.held && model.queue.length) return { text: "the rest wait for your next enter" };
  if (model.state === "waiting" && model.queue.some((item) => !item.failed)) return { text: "sends when the chat opens" };
  if (inFlight(model)) return { text: model.send?.steer ? "next step" : "sending" };
  if (model.queue[0]?.images && !model.queue[0].failed && model.state === "steerable") return { text: "images go when the turn ends" };
  if (model.queue[0]?.failed && model.queue[0].held) return { text: MAYBE_SENT, problem: true };
  if (model.queue[0]?.failed) return { text: "a message was not sent. retry, edit, or cancel it", problem: true };
  return { text: "" };
}

const start = (model: ComposerModel, item: QueuedMessage, steer: boolean): ComposerTransition => {
  const attempt = model.nextAttempt;
  return {
    model: { ...model, sending: true, send: { attempt, id: item.id, steer, ...(item.held ? { reused: item.held } : {}) }, nextAttempt: attempt + 1 },
    effect: { type: "submit", attempt, text: item.text, steer, ...(item.images ? { images: item.images } : {}), ...(item.held ? { deliveryId: item.held } : {}) },
  };
};

const next = (model: ComposerModel, turnRunning: boolean): ComposerTransition => {
  const head = model.queue[0];
  if (!head || head.failed || model.held || model.sending || !canSend(model.state)) return { model };
  // zeta takes images only as a new turn (`send_images` cannot steer): the row waits for the running turn to end
  if (head.images && turnRunning) return { model };
  return start(model, head, turnRunning);
};

export function transition(model: ComposerModel, event: ComposerEvent): ComposerTransition {
  switch (event.type) {
    case "state":
      return { model: { ...model, state: event.state, error: event.state !== "running" && event.state !== "steerable" && model.error?.kind === "stop" ? undefined : model.error } };
    case "edit":
      return { model: { ...model, draft: event.draft, error: model.error?.kind === "submit" ? undefined : model.error } };
    case "add-images":
      return { model: { ...model, images: [...model.images, ...event.images], error: model.error?.kind === "submit" ? undefined : model.error } };
    case "remove-image":
      return { model: { ...model, images: model.images.filter((_, index) => index !== event.index), error: model.error?.kind === "submit" ? undefined : model.error } };
    case "image-error":
      return { model: { ...model, error: { kind: "submit", text: event.message } } };
    case "submit": {
      if (!submitAction(model)) return { model };
      if (!model.draft.trim() && !model.images.length) return next({ ...model, held: false }, event.turnRunning);
      // an edited row can bring back images the box already holds: never send a set zeta would refuse
      const imageError = imageLimitError(model.images);
      if (imageError) return { model: { ...model, error: { kind: "submit", text: imageError } } };
      if (model.queue.length >= QUEUE_LIMIT) return { model: { ...model, error: { kind: "submit", text: `at most ${QUEUE_LIMIT} messages can wait. cancel one or wait for a reply.` } } };
      const item = { id: model.nextQueueId, text: model.draft, ...(model.images.length ? { images: model.images } : {}) };
      // the edited text of a failed head keeps its place in front of the rows it held back
      const queued = { ...model, draft: "", images: [], error: undefined, held: false, queue: model.held ? [item, ...model.queue] : [...model.queue, item], nextQueueId: model.nextQueueId + 1 };
      return next(queued, event.turnRunning);
    }
    case "next":
      return next(model, event.turnRunning);
    case "track":
      if (model.send?.attempt !== event.attempt) return { model };
      // the request may reach zeta from now on: the row is held under this id (a resend after a dropped id: the fresh one)
      return { model: { ...model, queue: model.queue.map((item) => item.id === model.send!.id ? { ...item, held: event.deliveryId } : item), send: { ...model.send, deliveryId: event.deliveryId, echoed: false } } };
    case "echo": {
      // a held row that is not in flight (failed, kept by an earlier page load, or retried and waiting): zeta took it after all, so it goes
      const sending = inFlight(model);
      const taken = (item: QueuedMessage) => item !== sending && item.held === event.deliveryId;
      if (model.queue.some(taken)) return { model: { ...model, queue: model.queue.filter((item) => !taken(item)) } };
      if (!model.send || model.send.deliveryId !== event.deliveryId) return { model };
      return { model: { ...model, send: { ...model.send, echoed: true } } };
    }
    case "confirm":
      if (model.send?.attempt !== event.attempt) return { model };
      return { model: { ...model, queue: model.queue.filter((item) => item.id !== model.send!.id), send: undefined } };
    case "reject": {
      if (model.send?.attempt !== event.attempt) return { model };
      // a failed message stays first in the list with its error; nothing after it goes out until retry, edit, or cancel.
      // `held` changes only on zeta's refusal of a fresh id. a refusal of a reused id may come before zeta checks it (no
      // active session), so zeta may still hold the first send: the row stays held
      const { id, deliveryId, reused } = model.send;
      const released = event.refused && deliveryId !== undefined && deliveryId !== reused;
      return { model: { ...model, queue: model.queue.map((item) => item.id === id ? { ...item, failed: event.message, tries: (item.tries ?? 0) + 1, held: released ? undefined : item.held } : item) } };
    }
    case "settle":
      if (model.send?.attempt !== event.attempt) return { model: { ...model, sending: false } };
      return { model: { ...model, sending: false, send: undefined } };
    case "retry":
      return { model: { ...model, queue: model.queue.map((item) => item.id === event.id ? { ...item, failed: undefined } : item) } };
    case "restore": {
      // edit a failed message: its text goes back to the front of the box, its row goes away, and the rows behind it wait.
      // a held row has no edit: zeta may hold its text, and Enter would send it again with a new id
      const item = model.queue.find((queued) => queued.id === event.id && queued.failed && !queued.held);
      if (!item) return { model };
      const queue = model.queue.filter((queued) => queued !== item);
      return { model: { ...model, draft: [item.text, model.draft].filter(Boolean).join("\n"), images: [...(item.images ?? []), ...model.images], queue, held: queue.length > 0 } };
    }
    case "cancel":
      if (inFlight(model)?.id === event.id) return { model };
      return { model: { ...model, queue: model.queue.filter((item) => item.id !== event.id) } };
    case "cancel-last": {
      const last = model.queue.at(-1);
      return last ? transition(model, { type: "cancel", id: last.id }) : { model };
    }
    case "stop":
      if (model.stopping) return { model };
      return { model: { ...model, stopping: true, error: undefined }, effect: { type: "stop" } };
    case "stop-reject":
      return { model: { ...model, error: { kind: "stop", text: `could not stop: ${event.message}` } } };
    case "stop-settle":
      return { model: { ...model, stopping: false } };
  }
}

export type EnterAction = "ignore" | "newline" | "submit";

export function enterAction(input: { key: string; shiftKey: boolean; isComposing: boolean; keyCode: number; mode: "insert" | "normal" | "visual" }): EnterAction {
  if (input.key !== "Enter" || input.isComposing || input.keyCode === 229) return "ignore";
  if (input.shiftKey && input.mode === "insert") return "newline";
  return input.shiftKey ? "ignore" : "submit";
}
