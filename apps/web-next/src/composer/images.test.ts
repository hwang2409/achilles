import { createChatQueues } from "./chatQueues";
import { createComposerDelivery, type SendIntent } from "./composerDelivery";
import { expect, test } from "bun:test";
import { deliverChatMessage } from "../zeta/message";
import { createComposerModel, transition } from "./composer-machine";
import { MAX_IMAGE_BYTES, readImages, type ComposerImage } from "./images";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const pngFile = (name = "image.png") => new File([Uint8Array.from(atob(PNG), (c) => c.charCodeAt(0))], name, { type: "image/png" });
// a file whose reported size is over zeta's limit; a check that read it would see only these few bytes
const bigFile = () => Object.defineProperty(pngFile("big.png"), "size", { value: MAX_IMAGE_BYTES + 1 });
const image: ComposerImage = { name: "a.png", mime_type: "image/png", data: PNG };

test.each([
  ["a png is read as base64 with its name", [pngFile("shot.png")], [], { images: [{ name: "shot.png", mime_type: "image/png", data: PNG }] }],
  ["a clipboard image with a name zeta refuses is named by its type", [pngFile("bad/name.jpg")], [image], { images: [{ name: "image-2.png", mime_type: "image/png", data: PNG }] }],
  ["an unsupported type adds nothing", [new File(["<svg/>"], "x.svg", { type: "image/svg+xml" })], [], { error: "images must be png, jpeg, gif, or webp." }],
  ["a non-image drop adds nothing", [new File(["text"], "notes.txt", { type: "text/plain" })], [], { error: "images must be png, jpeg, gif, or webp." }],
  ["a fifth image adds nothing", [pngFile()], [image, image, image, image], { error: "a message can carry at most 4 images." }],
  ["over 512 KiB in total adds nothing", [bigFile()], [], { error: "images can be at most 512 KiB in total." }],
])("%s", async (_name, files, held, expected) => {
  expect(await readImages(files, held)).toEqual(expected);
});

test("an image row waits for the running turn, then goes out as a new turn with its images", () => {
  const boxed = transition(createComposerModel("", "steerable"), { type: "add-images", images: [image] }).model;
  const waiting = transition(boxed, { type: "submit", turnRunning: true });
  expect(waiting.effect).toBeUndefined();
  expect(waiting.model).toMatchObject({ images: [], queue: [{ text: "", images: [image] }] });
  const sent = transition({ ...waiting.model, state: "idle" }, { type: "next", turnRunning: false });
  expect(sent.effect).toEqual({ type: "submit", attempt: 1, text: "", steer: false, images: [image] });
});

test("images go out as one send_images with a delivery id, and a refusal is not retried as a steer", async () => {
  const calls: Array<[string, Record<string, unknown>]> = [];
  const client = { request: async (method: string, params: Record<string, unknown>) => {
    calls.push([method, params]);
    if (calls.length === 1) return { accepted: true };
    throw Object.assign(new Error("a turn is already running"), { code: -32004 });
  } };
  await deliverChatMessage(client as never, "s1", "look", "d1", false, () => {}, async () => undefined, () => {}, [image]);
  expect(calls).toEqual([["send_images", { session_id: "s1", text: "look", images: [image], delivery_id: "d1" }]]);
  await expect(deliverChatMessage(client as never, "s1", "again", "d2", false, () => {}, async () => undefined, () => {}, [image])).rejects.toThrow("a turn is already running");
  expect(calls.map(([method]) => method)).toEqual(["send_images", "send_images"]);
});

let chatSeq = 0;
test("an image message in flight at a page reload keeps its images and delivery id for the retry", async () => {
  const previous = globalThis.localStorage;
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, writable: true, value: {
    get length() { return values.size; }, key: (index: number) => [...values.keys()][index] ?? null,
    getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); },
  } });
  const intents: SendIntent[] = [];
  const open = (queues: ReturnType<typeof createChatQueues>, onSubmit: (text: string, intent: SendIntent, track: (id: string) => void) => Promise<void>) =>
    queues.open("images-reload", { state: "idle", defaultValue: "", onDraftChange: () => {}, onDraftSubmit: () => {}, onSubmit });
  const first = open(createChatQueues(), (_text, intent, track) => { intents.push(intent); track("d1"); return new Promise(() => {}); });
  const detach = first.attach();
  try {
    first.edit("look");
    await first.addImages([pngFile("shot.png")]);
    void first.submit();
    await Promise.resolve();
    // the page reloads: its send never answers, and a new owner reads the kept row back
    const reloaded = open(createChatQueues(), async (_text, intent) => { intents.push(intent); });
    expect(reloaded.getModel().queue).toMatchObject([{ text: "look", held: "d1", images: [{ name: "shot.png", data: PNG }] }]);
    const attached = reloaded.attach();
    await reloaded.retry(1);
    attached();
    expect(intents.at(-1)).toEqual({ steer: false, deliveryId: "d1", images: [{ name: "shot.png", mime_type: "image/png", data: PNG }] });
  } finally {
    detach();
    Object.defineProperty(globalThis, "localStorage", { configurable: true, writable: true, value: previous });
  }
});

test("images in the box survive a switch to another chat and back", async () => {
  const queues = createChatQueues();
  const options = { state: "idle" as const, defaultValue: "", onDraftChange: () => {}, onDraftSubmit: () => {}, onSubmit: async () => {} };
  const first = queues.open("images-switch-a", options);
  const detach = first.attach();
  await first.addImages([pngFile("shot.png")]);
  // the user opens another chat: this composer unmounts, the page settles
  const other = queues.open("images-switch-b", options);
  const detachOther = other.attach();
  detach();
  queues.settle();
  detachOther();
  const back = queues.open("images-switch-a", options);
  const attached = back.attach();
  try {
    expect(back.getModel().images).toEqual([{ name: "shot.png", mime_type: "image/png", data: PNG }]);
  } finally { attached(); }
});

test("removing an image keeps the box and an image-only submit sends and clears its attachment", async () => {
  const sent: [string, SendIntent][] = [];
  const delivery = createComposerDelivery({ state: "idle", onDraftChange() {}, onDraftSubmit() {}, onSubmit: (text, intent) => { sent.push([text, intent]); } });
  const detach = delivery.attach();
  try {
    await delivery.addImages([pngFile("shot.png")]);
    expect(delivery.getModel().images).toEqual([{ ...image, name: "shot.png" }]);
    delivery.removeImage(0);
    expect(delivery.getModel().images).toEqual([]);
    await delivery.addImages([pngFile("shot.png")]);
    await delivery.submit();
    expect(sent).toEqual([["", { steer: false, images: [{ ...image, name: "shot.png" }] }]]);
    expect(delivery.getModel().images).toEqual([]);
    await delivery.addImages([bigFile()]);
    expect(delivery.getModel()).toMatchObject({ images: [], error: { text: "images can be at most 512 KiB in total." } });
    await delivery.submit();
    expect(sent).toHaveLength(1);
  } finally { detach(); }
});
