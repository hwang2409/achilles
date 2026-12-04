import "../test-dom";
import { afterEach, expect, test } from "bun:test";
import { useSyncExternalStore } from "react";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import type { PathCompletionResult, SlashCommandInfo } from "@fulcrum/zeta";
import { Composer, type ComposerSlot } from "./Composer";
import { createComposerDelivery, type SendIntent } from "./composerDelivery";
import { MAYBE_SENT } from "./composer-machine";
import { PATH_DEBOUNCE_MS } from "./pathCompletion";

const mounted: (() => void)[] = [];
afterEach(() => { cleanup(); mounted.splice(0).forEach((detach) => detach()); });

const row = (name: string, description: string): SlashCommandInfo => ({ name, description, kind: "builtin", source: "builtin", client_only: false, unavailable: null });
const commands = [row("help", "list commands"), row("compact", "compact the context now"), row("status", "show session status")];
const paths: PathCompletionResult = { kind: "entries", entries: [{ text: "xs/", display: "@xs/", kind: "directory", startPosition: -1 }], truncated: false };

function Harness({ slot, enterSends = true, vim = false }: { slot: Omit<ComposerSlot, "model">; enterSends?: boolean; vim?: boolean }) {
  const model = useSyncExternalStore(slot.delivery.subscribe, slot.delivery.getModel);
  return <Composer slot={{ ...slot, model }} draft="" reason={null} locked={false} meta={null} note={null} keys={{ enterSends, vim }} />;
}

/** A composer over a real delivery owner; `onSubmit` is zeta's send (it may track a delivery id, then fail). */
function mount({ slash = commands as SlashCommandInfo[] | null, complete, onSubmit, enterSends, vim }: {
  slash?: SlashCommandInfo[] | null; complete?: (text: string) => Promise<PathCompletionResult>;
  onSubmit?: (text: string, intent: SendIntent, track: (id: string) => void) => unknown; enterSends?: boolean; vim?: boolean;
} = {}) {
  const ran: { name: string; arg: string }[] = [];
  const sent: [string, SendIntent][] = [];
  const delivery = createComposerDelivery({
    state: "idle", defaultValue: "", onDraftChange: () => {}, onDraftSubmit: () => {},
    onSubmit: async (text, intent, track) => { sent.push([text, intent]); await onSubmit?.(text, intent, track); },
    onCommand: (command) => { ran.push(command); return true; },
  });
  const detach = delivery.attach();
  mounted.push(detach);
  const completions = {
    slash: async () => slash, run: async () => null,
    paths: async (text: string) => complete ? complete(text) : { kind: "unavailable" } as PathCompletionResult,
  } as unknown as ComposerSlot["completions"];
  const ui = render(<Harness slot={{ delivery, completions }} enterSends={enterSends} vim={vim} />);
  const field = ui.container.querySelector("textarea")!;
  const type = (value: string) => act(async () => { fireEvent.change(field, { target: { value } }); });
  const key = (k: string, init: KeyboardEventInit = {}) => act(async () => { fireEvent.keyDown(field, { key: k, ...init }); });
  const options = (label = "commands") => [...ui.container.querySelectorAll(`[role="listbox"][aria-label="${label}"] [role="option"]`)];
  const selected = () => ui.container.querySelector('[role="option"][aria-selected="true"]')?.querySelector("span")?.textContent ?? null;
  return { ui, field, type, key, options, selected, ran, sent, delivery };
}

test("typing / lists the session's commands, and the field points at the chosen one", async () => {
  const c = mount();
  await c.type("/");
  expect(c.options().map((option) => option.textContent)).toEqual(["/helplist commands", "/compactcompact the context now", "/statusshow session status"]);
  expect(c.field.getAttribute("aria-expanded")).toBe("true");
  expect(c.field.getAttribute("aria-activedescendant")).toBe(c.options()[0]!.id);
  await c.type("/st");
  expect(c.options().map((option) => option.querySelector("span")!.textContent)).toEqual(["/status"]);
});

test("arrows, tab, and a click never run a command; enter runs the chosen one", async () => {
  const c = mount();
  await c.type("/");
  await c.key("ArrowDown");
  expect(c.selected()).toBe("/compact");
  await c.key("ArrowUp");
  await c.key("ArrowUp");
  expect(c.selected()).toBe("/status");
  await c.key("Tab");
  expect(c.field.value).toBe("/status ");
  await c.type("/");
  await act(async () => { fireEvent.click(c.options()[1]!); });
  expect(c.field.value).toBe("/compact ");
  // a side-effecting command waits for the user's enter
  expect(c.ran).toEqual([]);
  await c.type("/co");
  await c.key("Enter");
  expect(c.ran).toEqual([{ name: "compact", arg: "" }]);
  expect(c.sent).toEqual([]);
});

test("escape closes the menu and keeps the draft; enter then runs the typed draft; typing opens it again", async () => {
  const c = mount();
  await c.type("/he");
  await c.key("Escape");
  expect(c.options()).toEqual([]);
  expect(c.field.value).toBe("/he");
  expect(c.field.hasAttribute("aria-expanded")).toBe(false);
  await c.key("Enter");
  expect(c.ran).toEqual([{ name: "he", arg: "" }]);
  await c.type("/h");
  expect(c.options()).toHaveLength(1);
});

test("no command list (an older zeta) shows no menu", async () => {
  const c = mount({ slash: null });
  await c.type("/");
  expect(c.options()).toEqual([]);
  expect(c.field.hasAttribute("aria-expanded")).toBe(false);
});

test("enter on an exact name runs that name, even when a longer name that starts with it is listed first", async () => {
  const c = mount({ slash: [row("project-instructions", "edit AGENTS.md"), row("project", "show the project")] });
  await c.type("/project");
  expect(c.selected()).toBe("/project");
  await c.key("Enter");
  expect(c.ran).toEqual([{ name: "project", arg: "" }]);
});

test("with both lists on, / opens only the slash menu, a later @x opens only the path list, and enter with neither sends", async () => {
  const asked: string[] = [];
  const c = mount({ complete: async (text) => { asked.push(text); return paths; } });
  const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, PATH_DEBOUNCE_MS + 30)));
  const pathList = () => c.ui.container.querySelector('[role="listbox"][aria-label="path completions"]');
  await c.type("/");
  await settle();
  expect(c.options()).not.toEqual([]);
  expect(pathList()).toBeNull();
  expect(asked).toEqual([]);
  await c.key("ArrowDown");
  await c.key("Enter");
  expect(c.ran).toEqual([{ name: "compact", arg: "" }]);

  await act(async () => { fireEvent.change(c.field, { target: { value: "look at @x", selectionStart: 10, selectionEnd: 10 } }); });
  await settle();
  expect(c.options()).toEqual([]);
  expect(pathList()).not.toBeNull();
  expect(c.field.getAttribute("aria-controls")).toBe(pathList()!.id);
  await c.key("Enter");
  // enter took the path, not the send
  expect(c.field.value).toBe("look at @xs/");
  expect(c.sent).toEqual([]);
  await c.key("Escape");
  expect(pathList()).toBeNull();
  await c.key("Enter");
  expect(c.sent.map(([text]) => text)).toEqual(["look at @xs/"]);
});

test("an @path with no match says so; escape closes it and enter still sends", async () => {
  const c = mount({ complete: async () => ({ kind: "entries", entries: [], truncated: false }) });
  const pathList = () => c.ui.container.querySelector('[role="listbox"][aria-label="path completions"]');
  await act(async () => { fireEvent.change(c.field, { target: { value: "look at @apps", selectionStart: 13, selectionEnd: 13 } }); });
  await act(() => new Promise((resolve) => setTimeout(resolve, PATH_DEBOUNCE_MS + 30)));
  expect(pathList()?.textContent).toBe("no matching paths");
  // focus stays in the field, so the composer's live status region announces the empty result
  const status = () => document.getElementById(c.field.getAttribute("aria-describedby")!);
  expect(status()?.getAttribute("role")).toBe("status");
  expect(status()?.textContent).toContain("no matching paths");
  expect(c.field.hasAttribute("aria-activedescendant")).toBe(false);
  await c.key("Escape");
  expect(pathList()).toBeNull();
  expect(status()?.textContent).not.toContain("no matching paths");
  await act(async () => { fireEvent.change(c.field, { target: { value: "look at @app", selectionStart: 12, selectionEnd: 12 } }); });
  await act(() => new Promise((resolve) => setTimeout(resolve, PATH_DEBOUNCE_MS + 30)));
  expect(pathList()).not.toBeNull();
  await c.key("Enter");
  expect(c.sent.map(([text]) => text)).toEqual(["look at @app"]);
});

test("send with Enter off: Enter is a new line, and Ctrl or Command+Enter sends", async () => {
  const c = mount({ enterSends: false });
  await c.type("first line");
  await c.key("Enter");
  expect(c.sent).toEqual([]);
  await c.key("Enter", { ctrlKey: true });
  expect(c.sent.map(([text]) => text)).toEqual(["first line"]);
  await c.type("second");
  await c.key("Enter", { metaKey: true });
  expect(c.sent.map(([text]) => text)).toEqual(["first line", "second"]);
});

// resend protection: a send that may have reached zeta is never sent again by itself, has no edit (an edit would send
// the text again under a new id), and an explicit retry reuses its delivery id, once, however often it is pressed.
test("a maybe-sent message waits for an explicit retry, which reuses its delivery id once", async () => {
  let lose = true;
  const c = mount({ onSubmit: async (_text, _intent, track) => {
    track("delivery-1");
    if (lose) throw new Error("socket closed");
  } });
  await c.type("send once");
  await c.key("Enter");
  const rowText = () => c.ui.container.querySelector(".comp-queue li")?.textContent ?? "";
  expect(rowText()).toContain("maybe not sent");
  expect(c.ui.container.querySelector(".comp-status")?.textContent).toBe(MAYBE_SENT);
  expect(c.ui.container.querySelector('[aria-label="Edit: send once"]')).toBeNull();
  // nothing goes out again by itself: not on an empty Enter, not on a new message
  await c.key("Enter");
  await c.type("next message");
  await c.key("Enter");
  expect(c.sent.map(([text]) => text)).toEqual(["send once"]);
  lose = false;
  const retry = c.ui.getByRole("button", { name: "Retry: send once" });
  await act(async () => { fireEvent.click(retry); fireEvent.click(retry); });
  expect(c.sent.map(([text, intent]) => [text, intent.deliveryId])).toEqual([["send once", undefined], ["send once", "delivery-1"], ["next message", undefined]]);
  expect(c.ui.container.querySelector(".comp-queue")).toBeNull();
});

// vim keys: codemirror-vim runs normal-mode keys; achilles takes Enter (send), ":" (no ex line), and Escape in normal mode
async function vimBox(doc: string) {
  const c = mount({ vim: true });
  const content = c.ui.container.querySelector<HTMLElement>(".cm-content")!;
  const keys = async (...names: string[]) => { await act(async () => { for (const k of names) content.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true })); }); };
  await act(async () => { c.delivery.edit(doc); });
  return { ...c, keys, doc: () => c.delivery.getModel().draft, status: () => c.ui.container.querySelector(".comp-status")?.textContent };
}

test("vim: editing after an external draft update appends at the end", async () => {
  const draft = "sync_stock failed on revision 1: handler_failed\ntrace synthetic";
  const c = await vimBox(draft);
  fireEvent.keyDown(c.ui.getByLabelText("Message zeta"), { key: "Enter", shiftKey: true });
  expect(c.doc()).toBe(`${draft}\n`);
});

test.each([
  { name: "r replaces the char under the cursor", doc: "hello", keys: ["Escape", "0", "r", "Z"], expected: "Zello" },
  { name: "~ toggles case", doc: "hello", keys: ["Escape", "0", "~"], expected: "Hello" },
  { name: "J joins lines", doc: "foo\nbar", keys: ["Escape", "g", "g", "J"], expected: "foo bar" },
  { name: ". repeats the last change", doc: "aaaa", keys: ["Escape", "0", "x", "."], expected: "aa" },
])("vim normal-mode key: $name", async ({ doc, keys, expected }) => {
  const c = await vimBox(doc);
  await c.keys(...keys);
  expect(c.doc()).toBe(expected);
});

test("vim: the box says its mode, : shows the ex-off note and keeps the draft, and Enter in normal mode sends", async () => {
  const c = await vimBox("hello");
  expect(c.status()).toBe("vim · insert");
  await c.keys("Escape");
  expect(c.status()).toBe("vim · normal");
  await c.keys(":");
  expect(c.status()).toBe("ex commands are off here");
  expect(c.doc()).toBe("hello");
  await c.keys("Enter");
  expect(c.sent.map(([text]) => text)).toEqual(["hello"]);
});

test("disconnected composer disables the send button and explains why", () => {
  const ui = render(<Composer slot={null} draft="my draft" reason="Zeta is not running" locked meta={null} note={null} keys={{ enterSends: true, vim: false }} />);
  const send = ui.getByRole<HTMLButtonElement>("button", { name: "Send message" });
  expect(ui.getByRole<HTMLTextAreaElement>("textbox", { name: "Message zeta" }).readOnly).toBe(true);
  expect(send.title).toBe("Zeta is not running");
  expect(ui.getByRole("status").textContent).toBe("Zeta is not running");
  expect(send.disabled).toBe(true);
});

// fail-first: on 55cae5c5 a read-only composer still let typing, image removal, and the queue rows change its model.
test("a composer whose chat moves to another tab: every change is refused, from its controls and at action time", async () => {
  let fail = true;
  const sent: string[] = [];
  const base = {
    state: "idle" as const, defaultValue: "", onDraftChange: () => {}, onDraftSubmit: () => {},
    onSubmit: async (text: string) => { sent.push(text); if (fail) throw new Error("socket closed"); },
  };
  const delivery = createComposerDelivery(base);
  mounted.push(delivery.attach());
  const completions = { slash: async () => null, run: async () => null, paths: async () => ({ kind: "unavailable" }) } as unknown as ComposerSlot["completions"];
  const view = (locked: boolean) => {
    function Shown() {
      const model = useSyncExternalStore(delivery.subscribe, delivery.getModel);
      return <Composer slot={{ delivery, completions, model }} draft="" reason={locked ? "read-only · this chat is open in another tab or app" : null} locked={locked} meta={null} note={null} keys={{ enterSends: true, vim: false }} />;
    }
    return <Shown />;
  };
  const ui = render(view(false));
  // a failed row, a queued row behind it, a draft, and an image
  await act(async () => { delivery.edit("first"); await delivery.submit(); });
  fail = false;
  await act(async () => { delivery.edit("second"); await delivery.submit(); });
  await act(async () => { delivery.edit("my draft"); await delivery.addImages([new File([new Uint8Array([137, 80, 78, 71])], "shot.png", { type: "image/png" })]); });
  expect(delivery.getModel().queue.length).toBe(2);
  expect(delivery.getModel().images.length).toBe(1);

  // control moves to another tab or app
  await act(async () => { delivery.update({ ...base, state: "read-only", lockDraft: true }); delivery.sync("read-only"); ui.rerender(view(true)); });
  const before = JSON.stringify(delivery.getModel());
  const field = ui.container.querySelector("textarea")!;
  await act(async () => {
    fireEvent.change(field, { target: { value: "overwritten" } });
    fireEvent.keyDown(field, { key: "Enter" });
    for (const name of [/^Remove image/, /^Retry:/, /^Edit:/, /^Cancel message:/, /^Attach images/]) for (const button of ui.queryAllByRole("button", { name })) fireEvent.click(button);
  });
  expect(JSON.stringify(delivery.getModel())).toBe(before);
  // a click that raced the render reaches the owner directly: it refuses too
  const [failed, queued] = delivery.getModel().queue;
  await act(async () => {
    delivery.edit("overwritten"); delivery.removeImage(0); await delivery.addImages([new File([new Uint8Array([1])], "b.png", { type: "image/png" })]);
    await delivery.retry(failed!.id); delivery.restore(failed!.id); delivery.cancel(queued!.id); delivery.cancel(); await delivery.submit();
  });
  expect(JSON.stringify(delivery.getModel())).toBe(before);
  expect(sent).toEqual(["first"]);
  expect(field.readOnly).toBe(true);
});

// fail-first: a vim box that mounted read-only (the chat was opening) stayed in normal mode once writable, so typing ran
// normal-mode commands instead of inserting text.
test("vim: a box that mounts read-only starts in insert mode once it becomes writable", async () => {
  const delivery = createComposerDelivery({ state: "idle", defaultValue: "", onDraftChange: () => {}, onDraftSubmit: () => {}, onSubmit: async () => {} });
  mounted.push(delivery.attach());
  const completions = { slash: async () => null, run: async () => null, paths: async () => ({ kind: "unavailable" }) } as unknown as ComposerSlot["completions"];
  function Shown({ locked }: { locked: boolean }) {
    const model = useSyncExternalStore(delivery.subscribe, delivery.getModel);
    return <Composer slot={{ delivery, completions, model }} draft="" reason="opening the chat" locked={locked} meta={null} note={null} keys={{ enterSends: true, vim: true }} />;
  }
  const ui = render(<Shown locked />);
  await act(async () => {});
  await act(async () => { ui.rerender(<Shown locked={false} />); });
  expect(ui.container.querySelector(".comp-status")?.textContent).toBe("vim · insert");
});
