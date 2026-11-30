import "../test-dom";
// @ts-expect-error Bun supplies this module at test time; the web project does not install Bun types.
import { afterEach, expect, mock, test } from "bun:test";
import { useState } from "react";
import { REVIEW_KINDS } from "./reviewKinds";
import { Confirmation, reviewText as text, type ConfirmationProps } from "./Confirmation";
import { withReviews } from "./testReviews";
// bun links CommonJS react-dom before this file's imports run, so it loads only after the DOM above exists.
const { act, cleanup, fireEvent, render: bare, within } = await import("@testing-library/react");
const render = withReviews(bare);

afterEach(() => { clock?.restore(); clock = null; cleanup(); document.body.replaceChildren(); });

const common = { action: text("turn off"), keep: text("keep current"), effect: text("new sessions will not get github tools") };
type Inline = Extract<ConfirmationProps, { level: 1 }>;
function Row({ execute }: Pick<Inline, "execute">) {
  const [value, setValue] = useState(text("on"));
  return <Confirmation {...common} level={1} kind="mcpEnabled" label={text("github")} value={value} onCommitted={setValue}
    execute={execute} checkResult={async () => ({ status: "unknown" })} />;
}

function review(execute: Extract<ConfirmationProps, { level: 2 }>["execute"], options?: Partial<Extract<ConfirmationProps, { level: 2 }>>) {
  const activity = document.body.appendChild(document.createElement("section"));
  const ui = render(<Confirmation {...common} level={2} kind="agentsCancel" title={text("cancel paper?")} action={text("cancel run")}
    scope={text("child of lead")} current={text("running")} after={text("cancelled")} undo={text("work in progress can be lost")}
    fields={[{ label: text("credential"), value: { provided: true } }]}
    proof={{ kind: "name", name: text("paper") }} activity={activity} execute={execute}
    checkResult={async () => ({ status: "unknown" })} {...options} />);
  const opener = ui.getByRole("button", { name: "cancel run" });
  fireEvent.click(opener);
  const modal = ui.getByRole("dialog", { name: "cancel paper?" });
  return { opener, modal, dialog: within(modal), activity: within(activity) };
}
const cancel = (dialog: HTMLElement) => fireEvent(dialog, new Event("cancel", { cancelable: true }));
async function settle(operation: string, action: () => void) {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      act(async () => { action(); }),
      new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error(`timed out: ${operation}`)), 1_000); }),
    ]);
  } finally { clearTimeout(timeout); }
}
const click = (button: HTMLElement) => settle(`click ${button.textContent}`, () => { fireEvent.click(button); });
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

test("inline confirm takes focus; Escape keeps the authoritative state without writing", () => {
  const execute = mock(async () => ({ status: "unknown" as const }));
  const ui = render(<Row execute={execute} />);
  const opener = ui.getByRole("button", { name: "turn off" });
  fireEvent.click(opener);
  const confirm = within(ui.getByRole("group")).getByRole("button", { name: "turn off" });
  expect(document.activeElement).toBe(confirm);
  fireEvent.keyDown(confirm, { key: "Escape" });
  expect(document.activeElement).toBe(opener);
  expect(ui.getByText("on")).toBeTruthy();
  expect(execute).not.toHaveBeenCalled();
});

test("inline pending locks only its row; success uses the returned value and timestamps the receipt", async () => {
  const pending = deferred<Awaited<ReturnType<Inline["execute"]>>>();
  const ui = render(<><Row execute={() => pending.promise} /><button>other row</button></>);
  const opener = ui.getByRole("button", { name: "turn off" });
  fireEvent.click(opener);
  await click(within(ui.getByRole("group")).getByRole("button", { name: "turn off" }));
  expect(opener.hasAttribute("disabled")).toBe(true);
  expect(ui.getByRole("button", { name: "other row" }).hasAttribute("disabled")).toBe(false);
  expect(ui.getByText("Saving…")).toBeTruthy();
  expect(ui.getByText("on")).toBeTruthy();
  await settle("deliver inline receipt", () => { pending.resolve({ status: "committed", value: text("off for new sessions"), receipt: text("github turned off") }); });
  expect(document.activeElement).toBe(opener);
  expect(ui.getByText("off for new sessions")).toBeTruthy();
  expect(ui.getByText(/github turned off at/).querySelector("time")?.dateTime).toMatch(/^\d{4}-\d{2}-\d{2}T/);
});

test("inline known failure keeps the old value and announces a safe failure", async () => {
  const ui = render(<Row execute={async () => ({ status: "failed", reason: "changed" })} />);
  fireEvent.click(ui.getByRole("button", { name: "turn off" }));
  await click(within(ui.getByRole("group")).getByRole("button", { name: "turn off" }));
  expect(ui.getByText("on")).toBeTruthy();
  const result = ui.getByRole("alert");
  expect(document.activeElement === result).toBe(true);
  expect(result.textContent).toContain("refresh before trying again");
  expect(ui.container.querySelector("time")).toBeNull();
});

test("name proof is exact, including case and whitespace; Escape before submit returns focus", () => {
  const execute = mock(async () => ({ status: "unknown" as const }));
  const { opener, modal, dialog } = review(execute);
  const name = dialog.getByRole("textbox", { name: "Type paper to confirm" });
  const submit = dialog.getByRole("button", { name: "cancel run" });
  expect(document.activeElement).toBe(name);
  expect(dialog.getByText("provided")).toBeTruthy();
  expect(dialog.getByText("Now → after")).toBeTruthy();
  expect(dialog.getByText("running → cancelled")).toBeTruthy();
  expect(dialog.getByText("Review", { selector: "header span" })).toBeTruthy();
  for (const value of ["", "Paper", "paper "]) {
    fireEvent.change(name, { target: { value } });
    expect(submit.hasAttribute("disabled")).toBe(true);
    fireEvent.submit(submit.closest("form")!);
  }
  expect(execute).not.toHaveBeenCalled();
  cancel(modal);
  expect(modal.isConnected).toBe(false);
  expect(document.activeElement).toBe(opener);
});

// every control of a review is the Button primitive. danger follows what the kind does, not the proof it asks for:
// a destructive kind commits with the danger Button even behind a checkbox, and the inline row's trigger is a secondary Button
const variantOf = (button: HTMLElement) => [button.textContent, button.className.split(" ").filter((name) => name.startsWith("ui-button")).join(" ")];
test("a review's controls are Buttons: a destructive kind commits with danger under any proof, another kind with primary", () => {
  const named = review(async () => ({ status: "unknown" as const }));
  expect(named.dialog.getAllByRole("button").filter((button) => button.closest("footer")).map(variantOf))
    .toEqual([["keep current", "ui-button"], ["cancel run", "ui-button ui-button-danger"]]);
  cleanup();
  const scoped = review(async () => ({ status: "unknown" as const }), { proof: { kind: "scope" } });
  expect(variantOf(scoped.dialog.getAllByRole("button").find((button) => button.closest("footer") && button.textContent === "cancel run")!)).toEqual(["cancel run", "ui-button ui-button-danger"]);
  cleanup();
  const spawn = review(async () => ({ status: "unknown" as const }), { kind: "agentsSpawn" });
  expect(variantOf(spawn.dialog.getAllByRole("button").find((button) => button.closest("footer") && button.textContent === "cancel run")!)).toEqual(["cancel run", "ui-button ui-button-primary"]);
  cleanup();
  const row = render(<Row execute={async () => ({ status: "unknown" as const })} />);
  expect(variantOf(row.getByRole("button", { name: "turn off" }))).toEqual(["turn off", "ui-button"]);
});

// the kinds whose action deletes, discards or cancels something. a new kind named for a loss must carry the mark too
const destructiveKinds = ["accountLoginCancel", "agentsCancel", "mcpAuthCancel", "mcpAuthLogout", "mcpRemove"];
const lossWord = /cancel|remove|delete|discard|logout|signout|revoke|clear|reset|wipe|archive|stop|kill|disconnect/i;
test("every kind that deletes, discards or cancels is marked destructive, and only those are", () => {
  const marked = Object.entries(REVIEW_KINDS).filter(([, kind]) => "destructive" in kind && kind.destructive).map(([name]) => name).sort();
  expect(marked).toEqual(destructiveKinds);
  const named = Object.keys(REVIEW_KINDS).filter((name) => lossWord.test(name));
  expect(named.filter((name) => !marked.includes(name)), "a kind named for a loss without destructive: true").toEqual([]);
});

test.each(Object.keys(REVIEW_KINDS))("%s commits with the danger Button exactly when it is marked destructive", (kind: string) => {
  const entry = REVIEW_KINDS[kind as keyof typeof REVIEW_KINDS];
  const props = { ...common, execute: async () => ({ status: "unknown" as const }), checkResult: async () => ({ status: "unknown" as const }), kind: kind as never };
  const ui = render(entry.level === 1
    ? <Confirmation {...props} level={1} label={text("row")} value={text("on")} onCommitted={() => {}} />
    : <Confirmation {...props} level={2} title={text("review")} scope={text("scope")} current={text("on")} after={text("off")} undo={text("undo")} proof={{ kind: "scope" }} />);
  fireEvent.click(ui.getByRole("button", { name: "turn off" }));
  const surface = entry.level === 2 ? document.querySelector<HTMLElement>("dialog")! : ui.container.querySelector<HTMLElement>(".confirmation-bar")!;
  const commit = within(surface).getAllByRole("button", { name: "turn off" }).at(-1)!;
  expect(variantOf(commit)).toEqual(["turn off", destructiveKinds.includes(kind) ? "ui-button ui-button-danger" : "ui-button ui-button-primary"]);
});

test("review invokes execute before confirm dispatch returns and maps a synchronous throw to unknown", async () => {
  const execute = mock(() => { throw new Error("private operation failure"); });
  const { dialog } = review(execute);
  fireEvent.change(dialog.getByRole("textbox"), { target: { value: "paper" } });
  const form = dialog.getByRole("button", { name: "cancel run" }).closest("form")!;
  await settle("submit a review with a synchronous throw", () => {
    fireEvent.submit(form);
    expect(execute).toHaveBeenCalledTimes(1);
  });
  expect(dialog.getByText("We could not confirm this. Check the Agents list before trying again.")).toBeTruthy();
  await settle("resubmit the review with an unknown result", () => { fireEvent.submit(form); });
  expect(execute).toHaveBeenCalledTimes(1);
});

test("pending locks dismissal and duplicate submit; unknown sends nothing again; only a read confirms success", async () => {
  const pending = deferred<Awaited<ReturnType<Inline["execute"]>>>();
  const execute = mock(() => pending.promise);
  const checkResult = mock(async () => ({ status: "committed" as const, receipt: text("paper cancelled") }));
  const { opener, modal, dialog, activity } = review(execute, { checkResult });
  fireEvent.change(dialog.getByRole("textbox"), { target: { value: "paper" } });
  const submit = dialog.getByRole("button", { name: "cancel run" });
  const form = submit.closest("form")!;
  await settle("submit the review twice", () => { fireEvent.submit(form); fireEvent.submit(form); });
  expect(execute).toHaveBeenCalledTimes(1);
  cancel(modal);
  expect(dialog.getByText("Finishing…")).toBeTruthy();
  expect(activity.queryByText(/paper cancelled/)).toBeNull();
  await settle("deliver unknown result", () => { pending.reject(new Error("private transport body")); });
  const check = dialog.getByRole("button", { name: "Check now" });
  fireEvent.submit(form);
  expect(modal.isConnected).toBe(true);
  expect(document.activeElement?.textContent).toBe("We could not confirm this. Check the Agents list before trying again.");
  expect(dialog.queryByText(/private transport body/)).toBeNull();
  expect(execute).toHaveBeenCalledTimes(1);
  await click(check);
  expect(checkResult).toHaveBeenCalledTimes(1);
  expect(execute).toHaveBeenCalledTimes(1);
  expect(modal.isConnected).toBe(false);
  expect(document.activeElement).toBe(opener);
  expect(activity.getByText(/paper cancelled at/).querySelector("time")).toBeTruthy();
  fireEvent.click(activity.getByRole("button", { name: "Dismiss receipt" }));
  expect(activity.queryByText(/paper cancelled/)).toBeNull();
});

test("scope proof gates submit; a known failure leaves a recoverable dialog open", async () => {
  const execute = mock(async () => ({ status: "failed" as const, reason: "not-applied" as const }));
  const { modal, dialog, activity } = review(execute, { proof: { kind: "scope" } });
  const scope = dialog.getByRole("checkbox", { name: "I reviewed the scope" });
  const submit = dialog.getByRole("button", { name: "cancel run" });
  expect(document.activeElement).toBe(scope);
  expect(dialog.queryByRole("textbox")).toBeNull();
  expect(submit.hasAttribute("disabled")).toBe(true);
  expect(dialog.getByText("Check the box to continue.").id).toBe(submit.getAttribute("aria-describedby"));
  fireEvent.click(scope);
  expect(dialog.queryByText("Check the box to continue.")).toBeNull();
  await click(submit);
  expect(execute).toHaveBeenCalledTimes(1);
  expect(modal.isConnected).toBe(true);
  expect(document.activeElement).toBe(dialog.getByRole("alert"));
  expect(dialog.getByRole("alert").textContent).toContain("you can try again");
  expect(submit.hasAttribute("disabled")).toBe(false);
  expect(activity.queryByRole("button")).toBeNull();
});

test("a refused failure says zeta is full, keeps the dialog open, and a message replaces the fixed copy", async () => {
  const results = [{ status: "failed" as const, reason: "refused" as const }, { status: "failed" as const, reason: "not-applied" as const, message: text("Not changed. Zeta refused this change: fixture") }];
  const execute = mock(async () => results.shift()!);
  const { modal, dialog } = review(execute, { proof: { kind: "scope", label: text("i understand the scope") } });
  fireEvent.click(dialog.getByRole("checkbox", { name: "i understand the scope" }));
  await click(dialog.getByRole("button", { name: "cancel run" }));
  expect(modal.isConnected).toBe(true);
  expect(dialog.getByRole("alert").textContent).toBe("Not changed. Too many tabs control zeta, or another app does. Close one, then try again.");
  await click(dialog.getByRole("button", { name: "cancel run" }));
  expect(dialog.getByRole("alert").textContent).toBe("Not changed. Zeta refused this change: fixture");
  expect(execute).toHaveBeenCalledTimes(2);
});

const focusCases = ([1, 2] as const).flatMap(level => ([
  "success", "refusal", "unknown", "keep", "Escape", "refusal then keep", "refusal then Escape",
] as const).map(path => ({ level, path })));

test.each(focusCases)("level $level focus: $path", async ({ level, path }: (typeof focusCases)[number]) => {
  const execute: Inline["execute"] = async () => path === "success"
    ? { status: "committed", value: text("off"), receipt: text("done") }
    : path === "unknown" ? { status: "unknown" } : { status: "failed", reason: "denied" };
  const action = level === 1 ? "turn off" : "cancel run";
  const ui = level === 1 ? render(<Row execute={execute} />) : null;
  const modal = level === 2 ? review(execute) : null;
  const opener = modal?.opener ?? ui!.getByRole("button", { name: action });
  if (ui) fireEvent.click(opener);
  const surface = modal?.modal ?? ui!.getByRole("group");
  const confirm = within(surface).getByRole("button", { name: action });
  if (modal) fireEvent.change(modal.dialog.getByRole("textbox"), { target: { value: "paper" } });
  if (path !== "keep" && path !== "Escape") await click(confirm);
  // A level 1 refusal already closed the bar. Reopen it to exercise subsequent dismissal.
  if (path.startsWith("refusal then") && level === 1) fireEvent.click(opener);
  if (path.endsWith("keep")) {
    const host = modal?.modal ?? ui!.getByRole("group");
    const button = within(host).getByRole("button", { name: "keep current" });
    button.focus();
    fireEvent.click(button);
  }
  if (path.endsWith("Escape")) {
    if (modal) cancel(modal.modal); // Native dialog Escape dispatches cancel.
    else fireEvent.keyDown(ui!.getByRole("group"), { key: "Escape" });
  }
  const target = path === "refusal" ? within(modal?.modal ?? ui!.container).getByRole("alert")
    : path === "unknown" ? within(surface).getByText(/^We could not confirm this\./) : opener;
  expect(document.activeElement === target).toBe(true);
});

// every locked review kind x how its request ends, through <Confirmation> itself. a review locks only while its request is in
// flight; the owner bounds that wait per kind, so no reply in time and an unknown result both unlock with a plain message
// that names where to check, and a Close that leaves. nothing is sent again and nothing is checked on its own.
// [kind, level, where, wait in ms, text while the request is in flight]
const kinds = [
  ["accountLogin", 2, "Accounts", 45_000, "Opening sign-in…"],
  ["accountLoginCancel", 1, "Accounts", 45_000, "Saving…"],
  ["accountSwitch", 2, "the account shown in this chat", 55_000, "Finishing…"],
  ["agentsCancel", 2, "the Agents list", 40_000, "Finishing…"],
  ["agentsSpawn", 2, "the Agents list", 40_000, "Finishing…"],
  ["authLogin", 2, "Accounts", 45_000, "Opening sign-in…"],
  ["mcpAdd", 2, "Connections", 55_000, "Finishing…"],
  ["mcpAuth", 2, "Connections", 75_000, "Finishing…"],
  ["mcpAuthLogout", 2, "Connections", 75_000, "Finishing…"],
  ["mcpAuthCancel", 1, "Connections", 65_000, "Saving…"],
  ["mcpChange", 2, "Connections", 55_000, "Finishing…"],
  ["mcpRemove", 2, "Connections", 55_000, "Finishing…"],
  ["mcpEnabled", 1, "Connections", 55_000, "Saving…"],
  ["mcpTest", 2, "Connections", 330_000, "Finishing…"],
  ["memory", 2, "the project's memory", 55_000, "Finishing…"],
  ["telemetryOff", 1, "Settings", 30_000, "Saving…"],
  ["telemetryOn", 2, "Settings", 30_000, "Finishing…"],
] as const;
type Ending = "reply ok" | "reply error" | "timeout" | "unknown";
const endings: Ending[] = ["reply ok", "reply error", "timeout", "unknown"];
const denied = "Not changed. Check your access before trying again.";
// [open, locked, message, Close leaves it, requests sent, result checks]
type Seen = [boolean, boolean, string, boolean, number, number];
function expected(level: 1 | 2, where: string, ending: Ending): Seen {
  if (ending === "reply ok") return [false, false, "", false, 1, 0];
  if (ending === "reply error") return level === 2 ? [true, false, denied, true, 1, 0] : [false, false, denied, false, 1, 0];
  return [true, false, `We could not confirm this. Check ${where} before trying again.`, true, 1, 0];
}

// a fake clock for this file's setTimeout only: it runs the timers that are due when the test moves it, once each, so a timer
// that some other code keeps re-arming cannot spin. restored in afterEach
let clock: { advance(ms: number): void; restore(): void } | null = null;
function fakeClock() {
  const real = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };
  const timers = new Map<number, { at: number; run: () => void }>();
  let now = 0;
  let next = 1;
  globalThis.setTimeout = ((run: () => void, ms = 0) => { const id = next++; timers.set(id, { at: now + ms, run }); return id; }) as never;
  globalThis.clearTimeout = ((id: number) => { timers.delete(id); }) as never;
  clock = {
    advance(ms) {
      now += ms;
      for (const [id, timer] of [...timers]) if (timer.at <= now) { timers.delete(id); timer.run(); }
    },
    restore() { Object.assign(globalThis, real); },
  };
  return clock;
}

async function end(kind: string, level: 1 | 2, ending: Ending) {
  const reply = deferred<Awaited<ReturnType<Inline["execute"]>>>();
  const execute = mock(() => ending === "timeout" ? reply.promise : Promise.resolve(ending === "reply ok"
    ? { status: "committed" as const, value: text("off"), receipt: text("done") }
    : ending === "unknown" ? { status: "unknown" as const } : { status: "failed" as const, reason: "denied" as const }));
  const checkResult = mock(async () => ({ status: "unknown" as const }));
  // the kind is plain data here: the table names each kind the owner must know
  const props = { ...common, execute, checkResult, kind: kind as never };
  const ui = render(level === 1
    ? <Confirmation {...props} level={1} label={text("row")} value={text("on")} onCommitted={() => {}} />
    : <Confirmation {...props} level={2} title={text("review")} scope={text("scope")} current={text("on")} after={text("off")}
      undo={text("undo")} proof={{ kind: "scope" }} />);
  fireEvent.click(ui.getByRole("button", { name: "turn off" }));
  const surface = () => level === 2 ? document.querySelector<HTMLElement>("dialog") : ui.container.querySelector<HTMLElement>(".confirmation-bar");
  if (level === 2) fireEvent.click(within(surface()!).getByRole("checkbox"));
  await act(async () => { fireEvent.click(within(surface()!).getAllByRole("button", { name: "turn off" }).at(-1)!); });
  const leave = () => {
    const node = surface();
    if (!node) return null;
    const close = level === 2 ? node.querySelector<HTMLButtonElement>(".dialog-close")
      : [...node.querySelectorAll("button")].find((button) => button.textContent === "Close" || button.textContent === common.keep) ?? null;
    return close && !close.disabled ? close : null;
  };
  return { reply, execute, checkResult, surface, leave };
}
const message = () => document.querySelector(".confirmation-status")?.textContent ?? "";
const look = async ({ surface, leave, execute, checkResult }: Awaited<ReturnType<typeof end>>): Promise<Seen> => {
  const open = !!surface();
  const text = message();
  const close = leave();
  if (close) await act(async () => { fireEvent.click(close); });
  return [open, open && !close, text, !!close && !surface(), execute.mock.calls.length, checkResult.mock.calls.length];
};

test("every locked review kind x reply ok, reply error, timeout, unknown: the review ends at its kind's bound, unlocks, and sends once", async () => {
  const seen = [];
  for (const [kind, level, , wait] of kinds) for (const ending of endings) {
    const time = fakeClock();
    const run = await end(kind, level, ending);
    if (ending === "timeout") {
      await act(async () => { time.advance(wait - 1); });
      // still in flight one ms before the bound: open, locked, and the kind's in-flight text
      seen.push([kind, "1 ms before the bound", !!run.surface(), !run.leave(), message()]);
      await act(async () => { time.advance(1); });
      // a reply after the bound changes nothing
      await act(async () => { run.reply.resolve({ status: "committed", value: text("off"), receipt: text("done") }); });
    }
    seen.push([kind, ending, ...await look(run)]);
    clock!.restore();
    clock = null;
    cleanup();
    document.body.replaceChildren();
  }
  expect(seen).toEqual(kinds.flatMap(([kind, level, where, , waiting]) => endings.flatMap((ending) => [
    ...(ending === "timeout" ? [[kind, "1 ms before the bound", true, true, waiting]] : []),
    [kind, ending, ...expected(level, where, ending)],
  ])));
  // the table covers every kind the owner knows, with its level, place and wait
  expect(Object.entries(REVIEW_KINDS).map(([kind, entry]) => [kind, entry.level, entry.where, entry.waitMs, "waiting" in entry ? entry.waiting : undefined]).sort())
    .toEqual(kinds.map(([kind, level, where, wait, waiting]) => [kind, level, where, wait, waiting === "Saving…" || waiting === "Finishing…" ? undefined : waiting]).sort());
});

// U2c minor 3: "check now" after the bound, while the first request has still not answered, read the result through the
// caller's check; the memory writer then refused it as "another memory action is in progress. nothing was sent", which is
// false for the first write. the owner knows that request is in flight, so the check waits for its own answer and says so
test("check now while the first request is still in flight waits for that request's answer, says so, and runs no check", async () => {
  const time = fakeClock();
  const first = deferred<{ status: "committed"; receipt: ReturnType<typeof text> }>();
  const checkResult = mock(async () => ({ status: "failed" as const, reason: "not-applied" as const, message: text("nothing was sent.") }));
  const ui = review(() => first.promise, { checkResult, external: undefined });
  fireEvent.change(ui.dialog.getByRole("textbox"), { target: { value: "paper" } });
  await act(async () => { fireEvent.submit(ui.modal.querySelector("form")!); });
  await act(async () => { time.advance(40_000); });
  expect(message()).toBe("We could not confirm this. Check the Agents list before trying again.");
  await act(async () => { fireEvent.click(ui.dialog.getByRole("button", { name: "Check now" })); });
  expect(message()).toBe("Your first request is still running. Waiting for its answer…");
  expect(checkResult).not.toHaveBeenCalled();
  await act(async () => { first.resolve({ status: "committed", receipt: text("run cancelled") }); });
  expect(document.querySelector("dialog[open]")).toBeNull();
  expect(ui.activity.getByText(/run cancelled/)).toBeTruthy();
  expect(checkResult).not.toHaveBeenCalled();
});

// U7d: the owner's bound is the one timer on a review's write. [kind, who ends a hung request today]. "owner": the caller runs
// on the review's signal and has no limit of its own, so the bound ends it. a number: todo, U7f moves that caller onto the
// signal; today its own first limit (ms) ends the request first, as a rejection, which must still be the owner's unknown
// result with focus in the review, never a silent close
const enders: Record<keyof typeof REVIEW_KINDS, "owner" | number> = {
  agentsSpawn: "owner", agentsCancel: "owner", accountLogin: "owner", authLogin: "owner",
  accountLoginCancel: 20_000, // todo U7f: login_cancel 20 s
  accountSwitch: 5_000, // todo U7f: account reads 5 s
  mcpAdd: 5_000, mcpRemove: 5_000, mcpChange: 5_000, mcpEnabled: 5_000, // todo U7f: each mcp write 5 s
  mcpAuth: 20_000, mcpAuthLogout: 20_000, mcpAuthCancel: 20_000, // todo U7f: auth start / cancel 20 s
  mcpTest: 300_000, // todo U7f: the test request's own signal; zeta's 300 s deadline
  memory: 10_000, // todo U7f: each memory write 10 s
  telemetryOff: 30_000, telemetryOn: 30_000, // todo U7f: no caller limit, so the bound ends it, but the signal is unused
};
test.each(kinds.map(([kind, level, where, wait]) => [kind, level, where, wait, enders[kind]] as const))("%s: a hung request ends unknown at exactly the owner's bound, which aborts its signal; a caller rejection is unknown with focus in the review", async (kind: keyof typeof REVIEW_KINDS, level: 1 | 2, where: string, wait: number, ender: "owner" | number) => {
  const unknownLine = `We could not confirm this. Check ${where} before trying again.`;
  for (const ending of ["hung", "rejects"] as const) {
    const time = fakeClock();
    try {
      const run = await end(kind, level, "timeout");
      const signal = (run.execute.mock.calls[0] as unknown as [AbortSignal | undefined])[0];
      const aborted = () => signal?.aborted ?? "no signal";
      if (ending === "hung") {
        await act(async () => { time.advance(wait - 1); });
        expect([aborted(), !!run.leave()], "1 ms before the bound").toEqual([false, false]);
        await act(async () => { time.advance(1); });
        expect([aborted(), message()], "at the bound").toEqual([true, unknownLine]);
      } else {
        // the caller gives up first: at its own limit today, at once for a caller on the owner's signal
        await act(async () => { time.advance(ender === "owner" ? 0 : Math.min(ender, wait - 1)); });
        await act(async () => { run.reply.reject(new Error("caller limit")); });
        expect([!!run.surface(), message()], "after the caller's rejection").toEqual([true, unknownLine]);
        expect(run.surface()!.contains(document.activeElement), "focus stays in the review").toBe(true);
      }
      expect([run.execute.mock.calls.length, run.checkResult.mock.calls.length]).toEqual([1, 0]);
    } finally {
      time.restore();
      clock = null;
      cleanup();
      document.body.replaceChildren();
    }
  }
});

// the frame labels are sentence case, in this order
test("a review lists What, Where, Now → after and Undo, exactly", () => {
  const { modal } = review(async () => ({ status: "unknown" }));
  expect([...modal.querySelectorAll(".confirmation-body > dl > div > dt")].map((label) => label.textContent))
    .toEqual(["What", "Where", "Now → after", "credential", "Undo"]);
});

// `details` is a slot of the review itself: with two reviews stacked, each shows its own, inside its own scrolling body
test("the details of two stacked reviews each render inside their own review", () => {
  const stacked = (name: string) => <Confirmation {...common} level={2} kind="memory" external={{}} title={text(`review ${name}`)}
    scope={text("fixture project")} current={text("in use")} after={text("done")} undo={text("you can undo this right after.")}
    proof={{ kind: "scope" }} details={<details><summary>Details</summary><code>{name}-id</code></details>}
    execute={async () => ({ status: "unknown" })} checkResult={async () => ({ status: "unknown" })} />;
  const ui = render(<>{stacked("first")}{stacked("second")}</>);
  const shown = (name: string) => [...ui.getByRole("dialog", { name: `review ${name}`, hidden: true }).querySelectorAll(".confirmation-body details code")].map((code) => code.textContent);
  expect({ first: shown("first"), second: shown("second") }).toEqual({ first: ["first-id"], second: ["second-id"] });
});
