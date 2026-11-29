import "../test-dom";
// @ts-expect-error Bun supplies this module at test time; the web project does not install Bun types.
import { afterEach, expect, jest, mock, test } from "bun:test";
import { useState } from "react";
import * as owner from "./Confirmation";
import { Confirmation, reviewText as text, type ConfirmationProps } from "./Confirmation";
// bun links CommonJS react-dom before this file's imports run, so it loads only after the DOM above exists.
const { act, cleanup, fireEvent, render, within } = await import("@testing-library/react");

afterEach(() => { jest.useRealTimers(); cleanup(); document.body.replaceChildren(); });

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
  expect(ui.getByText("saving…")).toBeTruthy();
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
  const name = dialog.getByRole("textbox", { name: "type paper to confirm" });
  const submit = dialog.getByRole("button", { name: "cancel run" });
  expect(document.activeElement).toBe(name);
  expect(dialog.getByText("provided")).toBeTruthy();
  expect(dialog.getByText("now → after")).toBeTruthy();
  expect(dialog.getByText("running → cancelled")).toBeTruthy();
  expect(dialog.getByText("review", { selector: "header span" })).toBeTruthy();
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
  expect(dialog.getByText("finishing…")).toBeTruthy();
  expect(activity.queryByText(/paper cancelled/)).toBeNull();
  await settle("deliver unknown result", () => { pending.reject(new Error("private transport body")); });
  const check = dialog.getByRole("button", { name: "check now" });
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
  fireEvent.click(activity.getByRole("button", { name: "dismiss receipt" }));
  expect(activity.queryByText(/paper cancelled/)).toBeNull();
});

test("scope proof gates submit; a known failure leaves a recoverable dialog open", async () => {
  const execute = mock(async () => ({ status: "failed" as const, reason: "not-applied" as const }));
  const { modal, dialog, activity } = review(execute, { proof: { kind: "scope" } });
  const scope = dialog.getByRole("checkbox", { name: "i reviewed the scope" });
  const submit = dialog.getByRole("button", { name: "cancel run" });
  expect(document.activeElement).toBe(scope);
  expect(dialog.queryByRole("textbox")).toBeNull();
  expect(submit.hasAttribute("disabled")).toBe(true);
  expect(dialog.getByText("check the box to continue.").id).toBe(submit.getAttribute("aria-describedby"));
  fireEvent.click(scope);
  expect(dialog.queryByText("check the box to continue.")).toBeNull();
  await click(submit);
  expect(execute).toHaveBeenCalledTimes(1);
  expect(modal.isConnected).toBe(true);
  expect(document.activeElement).toBe(dialog.getByRole("alert"));
  expect(dialog.getByRole("alert").textContent).toContain("you can try again");
  expect(submit.hasAttribute("disabled")).toBe(false);
  expect(activity.queryByRole("button")).toBeNull();
});

test("a refused failure says zeta is full, keeps the dialog open, and a message replaces the fixed copy", async () => {
  const results = [{ status: "failed" as const, reason: "refused" as const }, { status: "failed" as const, reason: "not-applied" as const, message: text("not changed. zeta refused this change: fixture") }];
  const execute = mock(async () => results.shift()!);
  const { modal, dialog } = review(execute, { proof: { kind: "scope", label: text("i understand the scope") } });
  fireEvent.click(dialog.getByRole("checkbox", { name: "i understand the scope" }));
  await click(dialog.getByRole("button", { name: "cancel run" }));
  expect(modal.isConnected).toBe(true);
  expect(dialog.getByRole("alert").textContent).toBe("not changed. too many tabs control zeta, or another app does. close one, then try again.");
  await click(dialog.getByRole("button", { name: "cancel run" }));
  expect(dialog.getByRole("alert").textContent).toBe("not changed. zeta refused this change: fixture");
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
// flight; the owner bounds that wait at 30 s, so no reply in time and an unknown result both unlock with a plain message
// that names where to check, and a Close that leaves. nothing is sent again and nothing is checked on its own
const kinds = [
  ["accountLogin", 2, "Accounts"], ["accountLoginCancel", 1, "Accounts"], ["accountSwitch", 2, "the account shown in this chat"],
  ["agentsCancel", 2, "the Agents list"], ["agentsSpawn", 2, "the Agents list"], ["authLogin", 2, "Accounts"],
  ["mcpAdd", 2, "Connections"], ["mcpAuth", 2, "Connections"], ["mcpAuthCancel", 1, "Connections"], ["mcpChange", 2, "Connections"],
  ["mcpEnabled", 1, "Connections"], ["mcpTest", 2, "Connections"], ["memory", 2, "the project's memory"],
  ["telemetryOff", 1, "Settings"], ["telemetryOn", 2, "Settings"],
] as const;
type Ending = "reply ok" | "reply error" | "timeout" | "unknown";
const endings: Ending[] = ["reply ok", "reply error", "timeout", "unknown"];
const WAIT = 30_000;
const denied = "not changed. check your access before trying again.";
// [open, locked, message, Close leaves it, requests sent, result checks]
type Seen = [boolean, boolean, string, boolean, number, number];
function expected(level: 1 | 2, where: string, ending: Ending): Seen {
  if (ending === "reply ok") return [false, false, "", false, 1, 0];
  if (ending === "reply error") return level === 2 ? [true, false, denied, true, 1, 0] : [false, false, denied, false, 1, 0];
  return [true, false, `We could not confirm this. Check ${where} before trying again.`, true, 1, 0];
}

async function end(kind: string, level: 1 | 2, ending: Ending, wait?: { ms: number; reason: string }) {
  const reply = deferred<Awaited<ReturnType<Inline["execute"]>>>();
  const execute = mock(() => ending === "timeout" ? reply.promise : Promise.resolve(ending === "reply ok"
    ? { status: "committed" as const, value: text("off"), receipt: text("done") }
    : ending === "unknown" ? { status: "unknown" as const } : { status: "failed" as const, reason: "denied" as const }));
  const checkResult = mock(async () => ({ status: "unknown" as const }));
  // the kind is plain data here: the table names each kind the owner must know
  const props = { ...common, wait, execute, checkResult, kind: kind as never };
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
const look = async ({ surface, leave, execute, checkResult }: Awaited<ReturnType<typeof end>>): Promise<Seen> => {
  const open = !!surface();
  const message = document.querySelector(".confirmation-status")?.textContent ?? "";
  const close = leave();
  if (close) await act(async () => { fireEvent.click(close); });
  return [open, open && !close, message, !!close && !surface(), execute.mock.calls.length, checkResult.mock.calls.length];
};

test("every locked review kind x reply ok, reply error, timeout, unknown: the review ends, unlocks, and sends once", async () => {
  jest.useFakeTimers();
  const seen = [];
  for (const [kind, level, where] of kinds) for (const ending of endings) {
    const run = await end(kind, level, ending);
    if (ending === "timeout") {
      await act(async () => { jest.advanceTimersByTime(WAIT - 1); });
      // still in flight one ms before the bound: locked, nothing to leave by
      seen.push([kind, "timeout - 1 ms", !!run.surface(), !run.leave()]);
      await act(async () => { jest.advanceTimersByTime(1); });
      // a reply after the bound changes nothing
      await act(async () => { run.reply.resolve({ status: "committed", value: text("off"), receipt: text("done") }); });
    }
    seen.push([kind, ending, ...await look(run)]);
    cleanup();
    document.body.replaceChildren();
  }
  expect(seen).toEqual(kinds.flatMap(([kind, level, where]) => endings.flatMap((ending) => [
    ...(ending === "timeout" ? [[kind, "timeout - 1 ms", true, true]] : []),
    [kind, ending, ...expected(level, where, ending)],
  ])));
  // the table covers every kind the owner knows, at its level
  expect(Object.fromEntries(Object.entries(owner.REVIEW_KINDS))).toEqual(Object.fromEntries(kinds.map(([kind, level, where]) => [kind, [level, where]])));
  expect(owner.REVIEW_WAIT_MS).toBe(WAIT);
});

test("a caller may wait longer than the owner's bound, never shorter", async () => {
  jest.useFakeTimers();
  const seen = [];
  for (const ms of [5_000, 60_000]) {
    const run = await end("agentsSpawn", 2, "timeout", { ms, reason: "fixture" });
    const states = [];
    for (const at of [5_000, WAIT, 60_000]) {
      await act(async () => { jest.advanceTimersByTime(at - (states.length ? [5_000, WAIT, 60_000][states.length - 1]! : 0)); });
      states.push([at, run.leave() ? "unlocked" : "locked"]);
    }
    seen.push([ms, states]);
    cleanup();
    document.body.replaceChildren();
  }
  expect(seen).toEqual([
    [5_000, [[5_000, "locked"], [WAIT, "unlocked"], [60_000, "unlocked"]]],
    [60_000, [[5_000, "locked"], [WAIT, "locked"], [60_000, "unlocked"]]],
  ]);
});
