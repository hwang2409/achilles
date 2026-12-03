import "../test-dom";
import { afterEach, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { ApprovalExpired, type ApprovalMethod } from "../zeta/approvals";
import { ApprovalActions, ApprovalContext, type Approvals } from "./ApprovalActions";

afterEach(cleanup);

function mount(approvals: Approvals) {
  const ui = render(<ApprovalContext.Provider value={approvals}><ApprovalActions requestId="req-1" tool="bash" /></ApprovalContext.Provider>);
  const button = (action: string) => ui.container.querySelector<HTMLButtonElement>(`[data-action="${action}"]`);
  return { ui, button };
}

test("each answer goes out once with its scope, and a second click while one is out sends nothing", async () => {
  for (const [action, expected] of [["approve", ["approve", "req-1", false]], ["approve-always", ["approve", "req-1", true]], ["deny", ["deny", "req-1", false]]] as const) {
    const calls: [ApprovalMethod, string, boolean | undefined][] = [];
    let answer!: () => void;
    const { ui, button } = mount({ reason: null, decide: (method, requestId, always) => { calls.push([method, requestId, always]); return new Promise<void>((resolve) => { answer = resolve; }); } });
    await act(async () => { fireEvent.click(button(action)!); });
    await act(async () => { fireEvent.click(button(action)!); fireEvent.click(button("approve")!); fireEvent.click(button("deny")!); });
    expect(calls).toEqual([expected]);
    expect(button("approve")!.getAttribute("aria-disabled")).toBe("true");
    await act(async () => { answer(); });
    ui.unmount();
  }
});

test("an expired request says why and offers no answer; another failure keeps the answers to try again", async () => {
  let failure: Error = new Error("zeta did not answer");
  const { ui, button } = mount({ reason: null, decide: async () => { throw failure; } });
  await act(async () => { fireEvent.click(button("approve")!); });
  expect(ui.getByRole("alert").textContent).toBe("zeta did not answer");
  expect(button("approve")!.hasAttribute("aria-disabled")).toBe(false);
  failure = new ApprovalExpired();
  await act(async () => { fireEvent.click(button("deny")!); });
  expect(ui.getByRole("alert").textContent).toBe("this approval is no longer open");
  expect(ui.container.querySelectorAll("button")).toHaveLength(0);
});

test("a tab that cannot answer shows the answers disabled with the reason, and a click sends nothing", async () => {
  const { ui, button } = mount({ reason: "read-only · zeta is full. take control above to answer.", decide: null });
  const approve = button("approve")!;
  expect(approve.getAttribute("aria-disabled")).toBe("true");
  expect(document.getElementById(approve.getAttribute("aria-describedby")!)?.textContent).toBe("read-only · zeta is full. take control above to answer.");
  await act(async () => { fireEvent.click(approve); });
  expect(ui.queryByRole("alert")).toBeNull();
});

test("hosted approvals disclose host execution and offer no persistent grant", () => {
  const { ui, button } = mount({ hosted: true, reason: null, decide: async () => {} });
  expect(button("approve-always")).toBeNull();
  expect(button("approve")).not.toBeNull();
  expect(ui.getByText(/without an OS sandbox/)).toBeTruthy();
});
