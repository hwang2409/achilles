import "../test-dom";
// @ts-expect-error Bun supplies this module at test time; the web project does not install Bun types.
import { afterEach, expect, test } from "bun:test";
import { useRef, useState, type ReactNode } from "react";
import { ChatAgents } from "../agents/ChatAgents";
import { BackgroundTasks } from "../chat/BackgroundTasks";
import { CommandPalette, ShortcutsSheet } from "../CommandPalette";
import { HistoryDialog } from "../page/HistoryDialog";
import { AggregateView } from "../telemetry/AggregateViews";
import { Confirmation, reviewText } from "./Confirmation";
import { Dialog } from "./Dialog";
import { createPortal } from "react-dom";
import { withReviews } from "./testReviews";
const { act, cleanup, fireEvent, render: bare, within } = await import("@testing-library/react");
const render = withReviews(bare);

const originalFetch = globalThis.fetch;
const originalMatchMedia = window.matchMedia;
afterEach(() => {
  cleanup();
  document.body.replaceChildren();
  globalThis.fetch = originalFetch;
  window.matchMedia = originalMatchMedia;
});

// a pointer that answers "(pointer: fine)" and "(pointer: coarse)" like a phone or a desktop
function pointer(kind: "fine" | "coarse") {
  window.matchMedia = ((query: string) => ({ matches: query.includes(kind), media: query, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
}

const text = reviewText;
const noSearch = async () => ({ items: [], next: null, done: true }) as never;
const tasks = { tasks: [], running: 0, replace() {} };
const toolData = {
  tab: "tools", ask: {}, total: 1, totals: { tool_calls: 1 },
  page: { items: [{ tool_name: "read_file", tool_type: "builtin", calls: 1, errors: 0, p50_ns: 1, p95_ns: 1, argument_bytes: 1, result_bytes: 1, last_ns: 1 }], next_cursor: null },
} as never;

type Close = () => void;
// each dialog the way its owner opens it: `open` is the control that opens it, the dialog then returns focus to it
const owned: Array<[string, (opener: HTMLElement | null, ref: { current: HTMLElement | null }, close: Close) => ReactNode]> = [
  ["history", (_, ref, close) => <HistoryDialog pageId="p1" credential="c" opener={ref} onClose={close} onChanged={() => {}} />],
  ["chat agents", (opener, _, close) => <ChatAgents client={null} store={null} sessionId="a" title="chat" controls={{} as never} send={{} as never} opener={opener} onClose={close} />],
  ["background tasks", (opener, _, close) => <BackgroundTasks client={null} sessionId="a" list={tasks} opener={opener} onClose={close} />],
];

function Owner({ dialog }: { dialog: (opener: HTMLElement | null, ref: { current: HTMLElement | null }, close: Close) => ReactNode }) {
  const [opener, setOpener] = useState<HTMLElement | null>(null);
  const ref = useRef<HTMLElement | null>(null);
  return <main>
    <button type="button" onClick={(event) => { ref.current = event.currentTarget; setOpener(event.currentTarget); }}>open</button>
    {opener && dialog(opener, ref, () => setOpener(null))}
  </main>;
}

const scrimClick = (dialog: Element) => { fireEvent.pointerDown(dialog); fireEvent.click(dialog); };
const escape = (dialog: Element) => fireEvent(dialog, new Event("cancel", { cancelable: true }));

// opens with the opener focused, closes one way, and reports where focus went
async function closeBy(ui: ReturnType<typeof render>, how: (dialog: Element) => void, open = () => ui.getByRole("button", { name: "open" })) {
  const opener = open();
  opener.focus();
  await act(async () => { fireEvent.click(opener); });
  const dialog = document.querySelector("dialog");
  expect(dialog?.open).toBe(true);
  // focus sits inside the open dialog, as in a browser (Happy DOM's showModal moves none)
  dialog!.querySelector<HTMLElement>("button, input")!.focus();
  await act(async () => { how(dialog!); });
  return { closed: document.querySelector("dialog") === null || !document.querySelector("dialog")!.open, focus: document.activeElement === opener };
}

for (const [name, dialog] of owned) {
  test(`${name}: Esc and a scrim click close it and focus returns to the opener`, async () => {
    globalThis.fetch = (async () => Response.json({ code: [], tools: [] })) as typeof fetch;
    const ui = render(<Owner dialog={dialog} />);
    expect([await closeBy(ui, escape), await closeBy(ui, scrimClick)]).toEqual([{ closed: true, focus: true }, { closed: true, focus: true }]);
  });
}

test("confirmation: Esc and a scrim click keep the state, write nothing, and focus returns to its trigger", async () => {
  const writes: string[] = [];
  const ui = render(<Confirmation level={2} kind="agentsCancel" surface="test" title={text("cancel paper?")} action={text("cancel run")} keep={text("keep running")}
    effect={text("stops the run")} scope={text("child of lead")} current={text("running")} after={text("cancelled")} undo={text("work in progress can be lost")}
    proof={{ kind: "scope" }} execute={async () => { writes.push("execute"); return { status: "committed", receipt: text("done") }; }}
    checkResult={async () => ({ status: "unknown" })} />);
  // the review portals to the body: scoping to the render container finds only the trigger, so a review left open fails below
  const trigger = () => within(ui.container).getByRole("button", { name: "cancel run" });
  expect([await closeBy(ui, escape, trigger), await closeBy(ui, scrimClick, trigger)]).toEqual([{ closed: true, focus: true }, { closed: true, focus: true }]);
  expect(writes).toEqual([]);
});

test("full name: Esc and a scrim click close it and focus returns to the name that opened it", async () => {
  const ui = render(<AggregateView data={toolData} reads={{} as never} bucket="hour" label="24h" open={() => {}} empty={null} />);
  const name = () => ui.getByRole("button", { name: "full tool name: read_file" });
  expect([await closeBy(ui, escape, name), await closeBy(ui, scrimClick, name)]).toEqual([{ closed: true, focus: true }, { closed: true, focus: true }]);
});

// the shell's layer stack returns focus for these two (AppAuthority.test.ts covers that); here they close on Esc and on the scrim
const shell: Array<[string, (close: Close) => ReactNode]> = [
  ["command palette", (close) => <CommandPalette commands={[]} pages={[]} searchChats={noSearch} onClose={close} />],
  ["keyboard shortcuts", (close) => <ShortcutsSheet onClose={close} />],
];
for (const [name, dialog] of shell) {
  test(`${name}: Esc and a scrim click ask the shell to close it`, async () => {
    const closes: string[] = [];
    const ui = render(<>{dialog(() => closes.push("close"))}</>);
    const node = ui.baseElement.querySelector("dialog")!;
    expect(node.open).toBe(true);
    escape(node);
    scrimClick(node);
    expect(closes).toEqual(["close", "close"]);
  });
}

// a plain dialog with a text body, the way a module opens one
const Sample = ({ onClose }: { onClose(): void }) => <Dialog title="Sample" onClose={onClose}><p>Some text to select</p></Dialog>;

const every: Array<[string, () => ReactNode]> = [
  ...owned.map(([name, dialog]): [string, () => ReactNode] => [name, () => dialog(null, { current: null }, () => {})]),
  ...shell.map(([name, dialog]): [string, () => ReactNode] => [name, () => dialog(() => {})]),
];

// the shortcuts sheet still lists the Esc key in its table: that is content, not a control
test("on a touch screen no control says esc; every dialog has one close control, named Close, at the end of its title bar", () => {
  globalThis.fetch = (async () => Response.json({ code: [], tools: [] })) as typeof fetch;
  pointer("coarse");
  const bars = every.map(([name, dialog]) => {
    const ui = render(<>{dialog()}</>);
    const node = ui.baseElement.querySelector("dialog")!;
    const esc = [...node.querySelectorAll("button")].filter((control) => /\besc\b/i.test(control.textContent ?? "")).length;
    const closes = [...node.querySelectorAll("button")].filter((button) => /^close$/i.test(button.textContent?.trim() ?? "") || /^close/i.test(button.getAttribute("aria-label") ?? ""));
    const row = [name, esc, closes.map((button) => button.textContent), closes[0] === node.querySelector("header")?.lastElementChild];
    cleanup();
    return row;
  });
  expect(bars).toEqual(every.map(([name]) => [name, 0, ["Close"], true]));
});

test("with a fine pointer the close control shows an esc hint that screen readers skip", () => {
  pointer("fine");
  const ui = render(<Sample onClose={() => {}} />);
  const close = ui.getByRole("button", { name: "Close", hidden: true });
  expect([close.textContent, close.querySelector("kbd")?.getAttribute("aria-hidden")]).toEqual(["Closeesc", "true"]);
});

test("mouse-opened dialogs carry the enter motion; the keyboard palette and shortcuts sheet open with none", () => {
  globalThis.fetch = (async () => Response.json({ code: [], tools: [] })) as typeof fetch;
  const motion = every.map(([name, dialog]) => {
    const ui = render(<>{dialog()}</>);
    const row = [name, ui.baseElement.querySelector("dialog")?.hasAttribute("data-motion")];
    cleanup();
    return row;
  });
  expect(motion).toEqual(every.map(([name]) => [name, name !== "command palette" && name !== "keyboard shortcuts"]));
});

test("a text drag that starts inside and ends on the scrim does not close the dialog", async () => {
  const closes: string[] = [];
  const ui = render(<Sample onClose={() => closes.push("close")} />);
  const node = ui.baseElement.querySelector("dialog")!;
  fireEvent.pointerDown(node.querySelector("h2")!);
  fireEvent.click(node);
  expect(closes).toEqual([]);
});

test("a press that starts on the scrim and ends on the dialog content does not close the dialog", async () => {
  const closes: string[] = [];
  const ui = render(<Sample onClose={() => closes.push("close")} />);
  const node = ui.baseElement.querySelector("dialog")!;
  fireEvent.pointerDown(node);
  fireEvent.pointerUp(node.querySelector("h2")!);
  // the click then targets the common ancestor: the dialog box, the same node as the scrim
  fireEvent.click(node);
  expect(closes).toEqual([]);
});

test("background tasks: when the opener left while the list was open, focus goes to the control beside it, with no header markup", async () => {
  function Header() {
    const [opener, setOpener] = useState<HTMLElement | null>(null);
    const [chip, setChip] = useState(true);
    return <div>
      {chip && <button type="button" onClick={(event) => setOpener(event.currentTarget)}>1 task</button>}
      <button type="button">Agents</button>
      <button type="button" onClick={() => setChip(false)}>finish</button>
      {opener && <BackgroundTasks client={null} sessionId="a" list={tasks} opener={opener} onClose={() => setOpener(null)} />}
    </div>;
  }
  const ui = render(<Header />);
  await act(async () => { fireEvent.click(ui.getByRole("button", { name: "1 task" })); });
  // the last task ends: the chip goes while the list stays open
  await act(async () => { fireEvent.click(ui.getByRole("button", { name: "finish", hidden: true })); });
  const dialog = document.querySelector("dialog")!;
  dialog.querySelector("button")!.focus();
  await act(async () => { escape(dialog); });
  expect(document.activeElement?.textContent).toBe("Agents");
});

test("Esc in a dialog opened over another (a review portalled out of the chat agents dialog) closes only the top one", async () => {
  const closes: string[] = [];
  const ui = render(<Dialog title="Agents in this chat" onClose={() => closes.push("agents")}>
    {createPortal(<Dialog title="spawn an agent" onClose={() => closes.push("review")}><p>review</p></Dialog>, document.body)}
  </Dialog>);
  const review = ui.getByRole("dialog", { name: "spawn an agent" });
  await act(async () => { escape(review); });
  expect(closes).toEqual(["review"]);
});

// chromium: close() on a modal that is being removed restores focus to the field in a state that drops typed text,
// so a shell-owned dialog (the palette, the shortcuts sheet) is only removed, as before; a dialog with an opener still closes
test("an unmounting shell-owned dialog is removed without close(); one with an opener closes first", () => {
  const original = HTMLDialogElement.prototype.close;
  const closed: string[] = [];
  HTMLDialogElement.prototype.close = function (this: HTMLDialogElement, value?: string) { closed.push(this.className); return original.call(this, value); };
  try {
    const opener = document.body.appendChild(document.createElement("button"));
    const shell = render(<Dialog className="shell-owned" title="Palette" onClose={() => {}}><p>x</p></Dialog>);
    shell.unmount();
    const owned = render(<Dialog className="with-opener" title="History" opener={opener} onClose={() => {}}><p>x</p></Dialog>);
    owned.unmount();
    expect(closed).toEqual(["dialog with-opener"]);
  } finally {
    HTMLDialogElement.prototype.close = original;
  }
});

// every close route x lock state, through the real Dialog and Confirmation. chromium's close watcher: once a cancel was
// prevented, a later Esc with no user activation is not cancelable and closes the <dialog> natively (no cancel event); a
// modal shown with no user activation joins the group of the one below, and that Esc closes the whole group. a locked
// review (its request in flight) and every dialog under it stay open, the review on top, and nothing is sent again.
// happy-dom has no top layer: `layer` follows showModal() and close() the way the browser stacks modals
type Level = "outer" | "middle";
type Owner = { setOuter(state: "open" | "closed" | "gone"): void; showMiddle(): void };
function Nested({ depth, lock, closes, writes, owner }: { depth: 2 | 3; lock: "top" | "middle" | "none"; closes: Record<Level, number>; writes: string[]; owner: { current: Owner | null } }) {
  const [outer, setOuter] = useState<"open" | "closed" | "gone">("open");
  const [middle, setMiddle] = useState(false);
  owner.current = { setOuter, showMiddle: () => setMiddle(true) };
  if (outer === "gone") return null;
  const review = <Confirmation level={2} kind="agentsCancel" surface="test" title={text("review")} action={text("cancel run")} keep={text("keep running")}
    effect={text("stops the run")} scope={text("child of lead")} current={text("running")} after={text("cancelled")} undo={text("work in progress can be lost")}
    proof={{ kind: "scope" }} execute={() => { writes.push("execute"); return new Promise(() => {}); }}
    checkResult={async () => { writes.push("check"); return { status: "unknown" }; }} />;
  return <Dialog title="outer" open={outer === "open"} onClose={() => { closes.outer++; setOuter("gone"); }}>
    {depth === 2 ? review : middle && createPortal(<Dialog title="middle" closeDisabled={lock === "middle"} onClose={() => { closes.middle++; setMiddle(false); }}>{review}</Dialog>, document.body)}
  </Dialog>;
}

// what chromium does on an Esc it no longer lets the page cancel: a cancel event that is not cancelable on each dialog of the
// close-watcher group, top down, then it closes each of them, in one task
const nativeEscape = (group: HTMLDialogElement[]) => {
  group.forEach((node) => fireEvent(node, new Event("cancel", { cancelable: false })));
  group.forEach((node) => node.close());
};
type Route = "Esc" | "native Esc" | "scrim" | "group close" | "owner open=false" | "owner unmount";
const routes: Record<Route, (top: HTMLDialogElement, all: HTMLDialogElement[], owner: Owner) => void> = {
  "Esc": (top) => escape(top),
  "native Esc": (top) => nativeEscape([top]),
  "scrim": (top) => scrimClick(top),
  "group close": (_, all) => nativeEscape([...all].reverse()),
  "owner open=false": (_, __, owner) => owner.setOuter("closed"),
  "owner unmount": (_, __, owner) => owner.setOuter("gone"),
};

// [depth, locked, route, open dialogs bottom to top, outer onClose calls, middle onClose calls]
const closeTable: Array<[2 | 3, "top" | "middle" | "none", Route, string[], number, number]> = [
  [2, "top", "Esc", ["outer", "review"], 0, 0],
  [2, "top", "native Esc", ["outer", "review"], 0, 0],
  [2, "top", "scrim", ["outer", "review"], 0, 0],
  [2, "top", "group close", ["outer", "review"], 0, 0],
  [2, "top", "owner open=false", ["review"], 0, 0],
  [2, "top", "owner unmount", [], 0, 0],
  [2, "none", "Esc", ["outer"], 0, 0],
  [2, "none", "native Esc", ["outer"], 0, 0],
  [2, "none", "scrim", ["outer"], 0, 0],
  [2, "none", "group close", [], 1, 0],
  [2, "none", "owner open=false", ["review"], 0, 0],
  [2, "none", "owner unmount", [], 0, 0],
  [3, "top", "Esc", ["outer", "middle", "review"], 0, 0],
  [3, "top", "native Esc", ["outer", "middle", "review"], 0, 0],
  [3, "top", "scrim", ["outer", "middle", "review"], 0, 0],
  [3, "top", "group close", ["outer", "middle", "review"], 0, 0],
  [3, "top", "owner open=false", ["middle", "review"], 0, 0],
  [3, "top", "owner unmount", [], 0, 0],
  [3, "middle", "Esc", ["outer", "middle"], 0, 0],
  [3, "middle", "native Esc", ["outer", "middle"], 0, 0],
  [3, "middle", "scrim", ["outer", "middle"], 0, 0],
  [3, "middle", "group close", ["outer", "middle"], 0, 0],
  [3, "middle", "owner open=false", ["middle", "review"], 0, 0],
  [3, "middle", "owner unmount", [], 0, 0],
  [3, "none", "Esc", ["outer", "middle"], 0, 0],
  [3, "none", "native Esc", ["outer", "middle"], 0, 0],
  [3, "none", "scrim", ["outer", "middle"], 0, 0],
  [3, "none", "group close", [], 1, 1],
  [3, "none", "owner open=false", ["middle", "review"], 0, 0],
  [3, "none", "owner unmount", [], 0, 0],
];

function topLayer() {
  const layer: HTMLDialogElement[] = [];
  const { showModal, close } = HTMLDialogElement.prototype;
  const leave = (node: HTMLDialogElement) => { if (layer.includes(node)) layer.splice(layer.indexOf(node), 1); };
  HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) { leave(this); layer.push(this); return showModal.call(this); };
  HTMLDialogElement.prototype.close = function (this: HTMLDialogElement, value?: string) { leave(this); return close.call(this, value); };
  return {
    shown: () => layer.filter((node) => node.open && node.isConnected).map((node) => node.querySelector("h2")?.textContent),
    restore() { Object.assign(HTMLDialogElement.prototype, { showModal, close }); },
  };
}

test("every close route x lock state, 5 times: a locked review and the dialogs under it stay open, review on top, nothing sent", async () => {
  const results = [];
  for (const [depth, lock, route] of closeTable) {
    const layer = topLayer();
    try {
      const closes = { outer: 0, middle: 0 };
      const writes: string[] = [];
      const owner: { current: Owner | null } = { current: null };
      render(<Nested depth={depth} lock={lock} closes={closes} writes={writes} owner={owner} />);
      // each level opens after the one below, as a user opens them
      if (depth === 3) await act(async () => { owner.current!.showMiddle(); });
      const trigger = [...document.querySelectorAll<HTMLButtonElement>("dialog button")].find((button) => button.textContent === "cancel run")!;
      await act(async () => { fireEvent.click(trigger); });
      const all = [...document.querySelectorAll("dialog")];
      const top = all.at(-1)!;
      if (lock === "top") {
        fireEvent.click(top.querySelector("input[type=checkbox]")!);
        await act(async () => { fireEvent.submit(top.querySelector("form")!); });
      }
      for (let press = 0; press < 5; press++) await act(async () => { routes[route](top, all, owner.current!); });
      results.push([depth, lock, route, layer.shown(), closes.outer, closes.middle, writes]);
    } finally {
      layer.restore();
      cleanup();
    }
  }
  expect(results).toEqual(closeTable.map(([depth, lock, route, open, outer, middle]) => [depth, lock, route, open, outer, middle, lock === "top" ? ["execute"] : []]));
});

test("an owner that closes on onClose and then sets open=false gets exactly one onClose", async () => {
  const closes: string[] = [];
  function Owner() {
    const [open, setOpen] = useState(true);
    return <Dialog title="History" open={open} onClose={() => { closes.push("close"); setOpen(false); }}><p>x</p></Dialog>;
  }
  const ui = render(<Owner />);
  const node = ui.baseElement.querySelector("dialog")!;
  await act(async () => { fireEvent.click(ui.getByRole("button", { name: "Close", hidden: true })); });
  // chromium fires the close event of that close() in a later task, after React's commit (happy-dom fires it inside it)
  await act(async () => { node.dispatchEvent(new Event("close")); });
  expect([closes, node.open]).toEqual([["close"], false]);
});

test("a locked dialog shown again after a native close does not replay the mouse-open motion", async () => {
  const motion: boolean[] = [];
  const { showModal } = HTMLDialogElement.prototype;
  HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) { motion.push(this.hasAttribute("data-motion")); return showModal.call(this); };
  try {
    const ui = render(<Dialog title="review" closeDisabled onClose={() => {}}><p>x</p></Dialog>);
    const node = ui.baseElement.querySelector("dialog")!;
    await act(async () => { node.close(); });
    // the first open has the motion, the re-show has none, and the attribute is back for the dialog's own exit
    expect([motion, node.open, node.hasAttribute("data-motion")]).toEqual([[true, false], true, true]);
  } finally {
    HTMLDialogElement.prototype.showModal = showModal;
  }
});

// the computed cascade of the app's real sheets (happy-dom resolves media queries and var(); it does not resolve light-dark(),
// so the colours under test are plain values set on a wrapper)
const sheets = ["tokens.css", "style.css", "surface/dialog.css", "surface/confirmation.css", "command-palette.css", "agents/agents.css", "chat/background-tasks.css"];
const happyDOM = (window as unknown as { happyDOM: { setViewport(size: { width: number; height: number }): void } }).happyDOM;
async function cascade<T>(width: number, run: () => T | Promise<T>): Promise<T> {
  const { readFileSync } = await import("node:fs");
  const viewport = { width: innerWidth, height: innerHeight };
  const styles = sheets.map((file) => document.head.appendChild(Object.assign(document.createElement("style"), { textContent: readFileSync(new URL(`../${file}`, import.meta.url), "utf8") })));
  happyDOM.setViewport({ width, height: 844 });
  try { return await run(); } finally { styles.forEach((style) => style.remove()); happyDOM.setViewport(viewport); }
}
const px = (element: Element | null, ...properties: string[]) => properties.map((property) => getComputedStyle(element!).getPropertyValue(property));

test("an enabled action in the title bar has the ink of Close; only status text in the bar is muted", async () => {
  const colors = await cascade(1440, () => {
    const ui = render(<div style={{ "--g1-fg": "rgb(1, 2, 3)", "--g1-muted": "rgb(4, 5, 6)" } as never}>
      <Dialog title="Agents in this chat" actions={<><span>saved</span><button type="button" className="ui-button">Refresh</button></>} onClose={() => {}}><p>x</p></Dialog>
    </div>);
    const bar = ui.baseElement.querySelector(".dialog-actions")!;
    return [px(bar.querySelector("button"), "color"), px(bar.querySelector("span"), "color"), px(ui.baseElement.querySelector(".dialog-close"), "color")];
  });
  expect(colors).toEqual([["rgb(1, 2, 3)"], ["rgb(4, 5, 6)"], ["rgb(1, 2, 3)"]]);
});

test("chat agents: Refresh is a secondary button, and + spawn agent starts on the content edge, not 24 px past it", async () => {
  const [refresh, spawn] = await cascade(1440, () => {
    const ui = render(<ChatAgents client={null} store={null} sessionId="a" title="chat" controls={{} as never} send={{} as never} opener={null} onClose={() => {}} />);
    return [ui.getByRole("button", { name: "Refresh", hidden: true }).className, px(ui.baseElement.querySelector(".dialog-content > .agents-spawn"), "padding-inline")];
  });
  // happy-dom reports logical properties as declared (`padding-inline: 0`), not as resolved physical sides
  expect([refresh, spawn]).toEqual(["ui-button", ["0"]]);
});

test("background tasks: the last row draws no rule of its own on the dialog's bottom edge", async () => {
  const rows = await cascade(1440, () => {
    const list = { ...tasks, tasks: [{ id: "1", command: "sleep 1", status: "exited", elapsed: 1, cancelable: false, at: 0 }, { id: "2", command: "sleep 2", status: "exited", elapsed: 2, cancelable: false, at: 0 }] };
    const ui = render(<BackgroundTasks client={null} sessionId="a" list={list as never} opener={null} onClose={() => {}} />);
    return [...ui.baseElement.querySelectorAll(".chat-tasks-rows li")].map((row) => px(row, "border-block-end")[0].split(" ")[0]);
  });
  expect(rows).toEqual(["1px", "0"]);
});

test("confirmation: the review body, proof and footer share the dialog's inset with the title bar, at 1440 and at 390", async () => {
  const insets = [];
  for (const width of [1440, 390]) insets.push(await cascade(width, async () => {
    const ui = render(<Confirmation level={2} kind="agentsCancel" surface="test" title={text("cancel paper?")} action={text("cancel run")} keep={text("keep running")}
      effect={text("stops the run")} scope={text("child of lead")} current={text("running")} after={text("cancelled")} undo={text("work in progress can be lost")}
      proof={{ kind: "scope" }} execute={async () => ({ status: "unknown" })} checkResult={async () => ({ status: "unknown" })} />);
    await act(async () => { fireEvent.click(ui.getByRole("button", { name: "cancel run" })); });
    const node = document.querySelector("dialog")!;
    const row = [width, ...[".dialog-bar", ".confirmation-body", ".confirmation-proof", "footer"].map((part) => px(node.querySelector(part), "padding-left", "padding-right").join(" "))];
    cleanup();
    return row;
  }));
  expect(insets).toEqual([[1440, "20px 20px", "20px 20px", "20px 20px", "20px 20px"], [390, "12px 12px", "12px 12px", "12px 12px", "12px 12px"]]);
});

// U2c strict m4: at 390 the unknown footer led with a disabled primary, and the undo row hid in the body's own scroll
test("at 390 an unknown review's footer is Check now and Close, and the whole sheet scrolls as one area", async () => {
  const seen = await cascade(390, async () => {
    const ui = render(<Confirmation level={2} kind="agentsSpawn" surface="test" title={text("spawn an agent")} action={text("spawn agent")} keep={text("keep draft")}
      effect={text("spawn worker")} scope={text("chat")} current={text("no child")} after={text("runs")} undo={text("no")}
      proof={{ kind: "scope" }} execute={async () => ({ status: "unknown" })} checkResult={async () => ({ status: "unknown" })} />);
    await act(async () => { fireEvent.click(ui.getByRole("button", { name: "spawn agent" })); });
    const node = document.querySelector("dialog")!;
    await act(async () => { fireEvent.click(node.querySelector('input[type="checkbox"]')!); });
    await act(async () => { fireEvent.submit(node.querySelector("form")!); });
    return [[...node.querySelectorAll("footer button")].map((button) => `${button.textContent}${(button as HTMLButtonElement).disabled ? " (disabled)" : ""}`),
      ...[".confirmation-body", ".confirmation-proof"].map((part) => px(node.querySelector(part), "overflow-y")[0]), px(node.querySelector("footer"), "position")[0]];
  });
  expect(seen).toEqual([["Check now", "Close"], "visible", "visible", "sticky"]);
});

test("at 390 the palette rows and the shortcuts groups start on the title bar's inset, and the Close ring draws inside the control", async () => {
  const entries = [{ id: "new", label: "New chat", run() {} }];
  const rows = await cascade(390, () => {
    const palette = render(<CommandPalette commands={entries} pages={[]} searchChats={noSearch} onClose={() => {}} />);
    const node = palette.baseElement.querySelector("dialog")!;
    const option = node.querySelector(".palette-option")!;
    const paletteRow = [px(node.querySelector(".dialog-bar"), "padding-left")[0], px(node.querySelector(".palette-results h2"), "padding-left")[0],
      px(option, "margin-inline", "padding-inline").join(" ")];
    cleanup();
    const sheet = render(<ShortcutsSheet onClose={() => {}} />);
    const close = sheet.baseElement.querySelector<HTMLElement>(".dialog-close")!;
    close.focus();
    const sheetRow = [px(sheet.baseElement.querySelector(".dialog-bar"), "padding-left")[0], px(sheet.baseElement.querySelector(".sheet-groups"), "padding-left")[0],
      close.matches(":focus-visible") ? px(close, "outline-offset")[0] : "no :focus-visible"];
    return [paletteRow, sheetRow];
  });
  // option: margin-inline then padding-inline as declared; the ring offset as declared (happy-dom does not evaluate calc())
  expect(rows).toEqual([["12px", "12px", "4px calc(12px - 4px)"], ["12px", "12px", "calc(-1 * 4px)"]]);
});

// D4: the page is dimmed once, at the token, however many modals are stacked. each <dialog> paints its own ::backdrop, so the
// held stack marks every modal under the top one as covered, and the real sheet takes the scrim off a covered one.
// happy-dom computes no ::backdrop; the real chromium check of the computed scrim is in scripts/gate-dialog.ts
test("stacked modals: only the top one draws the scrim, and the one below takes it back when the top closes", async () => {
  const seen = await cascade(1440, async () => {
    function Stack() {
      const [depth, setDepth] = useState(1);
      return <>
        <button type="button" onClick={() => setDepth((value) => value + 1)}>push</button>
        <button type="button" onClick={() => setDepth((value) => value - 1)}>pop</button>
        <Dialog title="outer" onClose={() => {}}>{depth > 1 && createPortal(<Dialog title="middle" onClose={() => {}}>
          {depth > 2 && createPortal(<Dialog title="top" onClose={() => {}}><p>x</p></Dialog>, document.body)}
        </Dialog>, document.body)}</Dialog>
      </>;
    }
    const ui = render(<Stack />);
    const covered = () => [...document.querySelectorAll("dialog")].filter((node) => node.open)
      .map((node) => [node.querySelector("h2")?.textContent, node.hasAttribute("data-covered")] as const)
      .sort(([a], [b]) => ["outer", "middle", "top"].indexOf(a!) - ["outer", "middle", "top"].indexOf(b!));
    // each level opens after the one below, as a user opens them
    for (let push = 0; push < 2; push++) await act(async () => { fireEvent.click(ui.getByRole("button", { name: "push", hidden: true })); });
    const states = [covered()];
    for (let pop = 0; pop < 2; pop++) {
      await act(async () => { fireEvent.click(ui.getByRole("button", { name: "pop", hidden: true })); });
      states.push(covered());
    }
    // the rule the sheet gives a covered modal's scrim, and the one every other scrim gets
    const rules = [...document.styleSheets].flatMap((sheet) => [...sheet.cssRules]) as CSSStyleRule[];
    const scrim = (selector: string) => rules.filter((rule) => rule.selectorText === selector).map((rule) => rule.style.getPropertyValue("background"));
    return [states, scrim(".dialog[data-covered]::backdrop"), scrim("::backdrop")];
  });
  expect(seen).toEqual([
    [[["outer", true], ["middle", true], ["top", false]], [["outer", true], ["middle", false]], [["outer", false]]],
    ["transparent"],
    ["var(--g1-scrim)"],
  ]);
});

test("the palette names the Settings pages in sentence case", () => {
  const palette = render(<CommandPalette commands={[]} pages={[]} searchChats={noSearch} onClose={() => {}} />);
  const labels = within(palette.baseElement).getAllByRole("option").map((option) => option.querySelector("span")?.textContent);
  expect(labels.filter((label) => /^(settings|accounts|connections|telemetry)$/i.test(label ?? ""))).toEqual(["Settings", "Accounts", "Connections", "Telemetry"]);
});
