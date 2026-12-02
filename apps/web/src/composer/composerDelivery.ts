import {
  createComposerModel,
  inFlight,
  SendRefused,
  transition,
  type ComposerEffect,
  type ComposerEvent,
  type ComposerModel,
  type ComposerState,
  type QueuedMessage,
} from "./composer-machine";
import { parseComposerInput } from "./commands";
import { readImages, type ComposerImage } from "./images";


const attempt = (action: () => unknown) =>
  new Promise<unknown>((resolve) => resolve(action()));
const errorText = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)) || "unknown error";

/** `deliveryId`: send with this id (a retry of a held row), not a new one; `images`: send them with the text */
export type SendIntent = { steer: boolean } & { deliveryId?: string; images?: ComposerImage[] };

export type DeliveryOptions = {
  state: ComposerState;
  defaultValue?: string;
  onSubmit(text: string, intent: SendIntent, track: (deliveryId: string) => void): unknown;
  onStop?(): unknown;
  onDraftChange: (text: string) => void;
  onDraftSubmit: (sent: string) => void;
  isTurnRunning?: () => boolean;
  /** another tab or app controls the chat: the draft and its images are its, so this tab does not change them */
  lockDraft?: boolean;
  /** Runs a local slash command instead of sending to the model; `draft` is the exact text it came from. Returns true when the draft should be cleared. */
  onCommand?: (command: { name: string; arg: string }, draft: string) => boolean;
};

export type ComposerDelivery = {
  getModel(): ComposerModel;
  /** The delivery id of the message this composer still shows in flight. The one owner of "is this steer pending": the
   * transcript hides zeta's steer echo with this id, and shows it once the composer lets the row go (zeta sends no live "delivered"). */
  inFlightId(): string | undefined;
  subscribe(listener: () => void): () => void;
  update(options: DeliveryOptions): void;
  sync(state: ComposerState, defaultValue?: string): void;
  edit(draft: string): void;
  /** Reads pasted or dropped files into the message's images, or shows why it cannot take them. */
  addImages(files: File[]): Promise<void>;
  removeImage(index: number): void;
  submit(): Promise<void>;
  retry(id: number): Promise<void>;
  /** zeta's transcript shows the prompt sent with this delivery id (in flight now, or a row an earlier page load kept). */
  echo(deliveryId: string): void;
  /** Edit a failed message: its text goes back into the box. */
  restore(id: number): void;
  cancel(id?: number): void;
  /** A composer mounts. The owner starts sends only while at least one composer is attached; the returned function detaches it. */
  attach(): () => void;
  attached(): boolean;
  stop(): Promise<void>;
};

/** `rows`: the chat's unsent messages that an earlier page load kept (all failed) */
export function createComposerDelivery(options: DeliveryOptions, rows: Omit<QueuedMessage, "id">[] = []): ComposerDelivery {
  let current = options;
  let model = createComposerModel(options.defaultValue ?? "", options.state, rows);
  const listeners = new Set<() => void>();

  const apply = (event: ComposerEvent, persistDraft = true) => {
    const draft = model.draft;
    const result = transition(model, event);
    if (result.model !== model) {
      model = result.model;
      for (const listener of listeners) listener();
    }
    if (!persistDraft) return result.effect;
    if (event.type === "submit" && model.draft !== draft) current.onDraftSubmit(draft);
    else if (model.draft !== draft || event.type === "edit") current.onDraftChange(model.draft);
    return result.effect;
  };

  let mounts = 0;
  const turnRunning = () => current.isTurnRunning?.() ?? current.state === "steerable";

  const deliver = async ({ attempt: sendAttempt, text, steer, images, deliveryId: reused }: Extract<ComposerEffect, { type: "submit" }>) => {
    const intent: SendIntent = { steer, ...(reused ? { deliveryId: reused } : {}), ...(images ? { images } : {}) };
    try {
      await attempt(() => current.onSubmit(text, intent, (deliveryId) => apply({ type: "track", attempt: sendAttempt, deliveryId })));
      apply({ type: "confirm", attempt: sendAttempt });
    } catch (failure) {
      apply({ type: "reject", attempt: sendAttempt, message: errorText(failure), refused: failure instanceof SendRefused });
    } finally {
      apply({ type: "settle", attempt: sendAttempt });
    }
  };

  // one message at a time, in order, each through the current props; with no composer attached, nothing new goes out
  const drain = async () => {
    while (mounts > 0) {
      apply({ type: "state", state: current.state });
      const effect = apply({ type: "next", turnRunning: turnRunning() });
      if (effect?.type !== "submit") return;
      await deliver(effect);
    }
  };

  const delivery: ComposerDelivery = {
    getModel: () => model,
    inFlightId: () => inFlight(model) && model.send?.deliveryId,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    update(next) {
      current = next;
    },
    sync(state, defaultValue) {
      apply({ type: "state", state });
      if (defaultValue !== undefined && defaultValue !== model.draft)
        apply({ type: "edit", draft: defaultValue }, false);
      void drain();
    },
    // checked when the action runs, not only by the disabled controls: control can move between a render and a click
    edit(draft) {
      if (current.lockDraft) return;
      apply({ type: "edit", draft });
    },
    async addImages(files) {
      if (!files.length || current.lockDraft) return;
      const read = await readImages(files, model.images);
      if (current.lockDraft) return;
      apply("error" in read ? { type: "image-error", message: read.error } : { type: "add-images", images: read.images });
    },
    removeImage(index) {
      if (current.lockDraft) return;
      apply({ type: "remove-image", index });
    },
    async submit() {
      if (!mounts || current.state === "read-only") return;
      apply({ type: "state", state: current.state });
      if (current.onCommand) {
        const parsed = parseComposerInput(model.draft);
        if (parsed.kind === "command") {
          // a slash command never reaches the model; the handler keeps or clears the draft
          if (current.onCommand({ name: parsed.name, arg: parsed.arg }, model.draft)) apply({ type: "edit", draft: "" });
          return;
        }
        // "//text" sends the literal "/text"
        if (parsed.text !== model.draft) apply({ type: "edit", draft: parsed.text });
      }
      const effect = apply({ type: "submit", turnRunning: turnRunning() });
      if (effect?.type === "submit") await deliver(effect);
      await drain();
    },
    echo(deliveryId) {
      apply({ type: "echo", deliveryId });
    },
    async retry(id) {
      if (current.state === "read-only") return;
      apply({ type: "retry", id });
      await drain();
    },
    restore(id) {
      if (current.state === "read-only") return;
      apply({ type: "restore", id });
      void drain();
    },
    cancel(id) {
      if (current.state === "read-only") return;
      apply(id === undefined ? { type: "cancel-last" } : { type: "cancel", id });
      void drain();
    },
    attach() {
      mounts += 1;
      void drain();
      let attachedNow = true;
      return () => {
        if (attachedNow) mounts -= 1;
        attachedNow = false;
      };
    },
    attached: () => mounts > 0,
    async stop() {
      if (!current.onStop || !mounts || current.state === "read-only") return;
      const effect = apply({ type: "stop" });
      if (effect?.type !== "stop") return;
      try {
        await attempt(current.onStop);
      } catch (failure) {
        apply({ type: "stop-reject", message: errorText(failure) });
      } finally {
        apply({ type: "stop-settle" });
      }
    },
  };
  return delivery;
}
