import { afterAll, afterEach, expect, spyOn, test } from "bun:test";
import type { ZetaClient } from "@fulcrum/zeta";
import { joinPagesProject, PAGES_PROJECT_NAME, PROJECT_INIT_FEATURE } from "./project";

const ROOT = "/synthetic/achilles/pages";
type Call = { method: string; params: unknown };

function fakeClient(answers: Array<() => unknown>, features = [PROJECT_INIT_FEATURE]) {
  const calls: Call[] = [];
  const client = {
    features,
    async request(method: string, params: unknown) { calls.push({ method, params }); return (answers.shift() ?? (() => { throw new Error("no answer"); }))(); },
    onClose() {},
    close() {},
  };
  return { client: client as unknown as ZetaClient, calls };
}
const created = () => ({ data: { project_id: "p_pages", name: PAGES_PROJECT_NAME, root: ROOT, created: true } });
const rpc = (code: number, reason?: string) => () => { throw Object.assign(new Error("refused"), { code, data: reason ? { code: "invalid_params", reason } : undefined }); };
const noWait = async () => {};
const warn = spyOn(console, "warn").mockImplementation(() => {});
afterEach(() => warn.mockClear());
afterAll(() => warn.mockRestore());

test("registers the pages root by name and returns zeta's project id", async () => {
  const { client, calls } = fakeClient([created]);
  expect(await joinPagesProject(client, ROOT, noWait)).toBe("p_pages");
  expect(calls).toEqual([{ method: "project_init", params: { directory: ROOT, name: "achilles pages" } }]);
});

test("an older zeta without the feature gets no call and no error", async () => {
  const { client, calls } = fakeClient([created], []);
  expect(await joinPagesProject(client, ROOT, noWait)).toBeNull();
  expect(calls).toEqual([]);
  expect(warn).not.toHaveBeenCalled();
});

// runs before the busy case: the page logs only its first failure
test("a refusal leaves chats project-less, never throws, and logs once", async () => {
  for (const reason of ["inside_git_repository", "inside_project", "home_directory"]) {
    const { client, calls } = fakeClient([rpc(-32602, reason)]);
    expect(await joinPagesProject(client, ROOT, noWait)).toBeNull();
    expect(calls.length).toBe(1);
  }
  expect(await joinPagesProject(fakeClient([rpc(-32008)]).client, ROOT, noWait)).toBeNull();
  expect(warn).toHaveBeenCalledTimes(1);
  expect(String(warn.mock.calls[0][0])).toContain("inside_git_repository");
});

test("a busy registry (-32004) is retried with a bounded backoff", async () => {
  const waits: number[] = [];
  const { client, calls } = fakeClient([rpc(-32004), rpc(-32004), created]);
  expect(await joinPagesProject(client, ROOT, async (ms) => { waits.push(ms); })).toBe("p_pages");
  expect(calls.length).toBe(3);
  expect(waits).toEqual([100, 300]);

  const busy = fakeClient([rpc(-32004), rpc(-32004), rpc(-32004), rpc(-32004), created]);
  expect(await joinPagesProject(busy.client, ROOT, noWait)).toBeNull();
  expect(busy.calls.length).toBe(4);
  expect(warn).not.toHaveBeenCalled(); // already logged once above
});
