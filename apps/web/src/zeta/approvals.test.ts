import { expect, mock, test } from "bun:test";
import { createApprovalDecider, type ApprovalClient } from "./approvals";

test.each([["approve", "allow"], ["deny", "deny"]] as const)("%s ends the pending approval after the server accepts", async (method, decision) => {
  const request = mock<ApprovalClient["request"]>(async () => ({ ok: true }));
  const dispatch = mock();
  const decide = createApprovalDecider({ request }, { getState: () => ({ outline: [] }), getItem: () => undefined, dispatch });
  await decide(method, "waiting");
  expect(request).toHaveBeenCalledWith(method, { request_id: "waiting" }, { timeoutMs: 15_000 });
  expect(dispatch).toHaveBeenCalledWith({ type: "approval_end", request_id: "waiting", decision: method, data: { decision } });
});

test("an expired approval leaves the store unchanged", async () => {
  const dispatch = mock();
  const request = async () => { throw Object.assign(new Error("approval not found"), { code: -32006 }); };
  const decide = createApprovalDecider({ request }, { getState: () => ({ outline: [] }), getItem: () => undefined, dispatch });
  await expect(decide("approve", "waiting")).rejects.toThrow("this approval expired while you were disconnected");
  expect(dispatch).not.toHaveBeenCalled();
});
