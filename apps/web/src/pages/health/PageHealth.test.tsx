import "../../test-dom";
import { afterEach, expect, spyOn, test } from "bun:test";
import { PageHealth } from "./PageHealth";

const { act, cleanup, fireEvent, render, waitFor, within } = await import("@testing-library/react");
const { createElement } = await import("react");

const realFetch = globalThis.fetch;
afterEach(() => { cleanup(); globalThis.fetch = realFetch; });

type Call = { url: string; method: string; body: string | null };
/** A fake server: `answer` picks each response; every call is recorded with its body. */
function serve(answer: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = { url: String(input), method: init?.method ?? "GET", body: typeof init?.body === "string" ? init.body : null };
    calls.push(call);
    return answer(call);
  }) as typeof fetch;
  return calls;
}
const now = Date.now() / 1000;
const job = (id: string, status: string, extra: object = {}) => ({
  id, name: `job-${id}`, status, attempt: 1, max_attempts: 1, trace_id: `trace-${id}`, error: null, message: null,
  logs: "", output_preview: null, created_at: now - 60, updated_at: now - 57.5, retried_by: null, ...extra,
});
const timeline = (over: object = {}) => ({
  title: "Synthetic", route: "/synthetic",
  events: [{ id: 1, revision: 2, created_at: new Date().toISOString(), kind: "build", state: "ok", summary: "build succeeded", detail: "" }],
  jobs: [job("j1", "failed", { error: "sync failed", message: "upstream said no", logs: "line one", output_preview: "{\"rows\":0}" }), job("j0", "succeeded")],
  schedules: [{ name: "nightly", job: "job-j1", interval_seconds: 3600, cron: null, enabled: true, last_run_at: null, next_run_at: null, error: null }],
  webhooks: [{ name: "incoming", job: "job-j1", path: "/api/hooks/abc", enabled: true, last_received_at: null }],
  ...over,
});
const secrets = [{ name: "API_KEY", declared: true, status: "missing", last_used_at: null }];
const route = (call: Call, events: () => Response) => call.url.endsWith("/events") ? events()
  : call.url.endsWith("/secrets") ? Response.json(secrets) : Response.json({}, { status: 404 });

test("failures come first, then recent activity, then schedules, webhooks, and secrets; a failure shows its time, duration, trace, and output", async () => {
  serve((call) => route(call, () => Response.json(timeline())));
  const view = render(createElement(PageHealth, { pageId: "p1" }));
  await view.findByText("Secrets");
  const headings = view.getAllByRole("heading").map((heading) => heading.textContent);
  expect(headings.filter((text) => ["Failures", "Recent activity", "Schedules", "Webhooks", "Secrets"].includes(text!)))
    .toEqual(["Failures", "Recent activity", "Schedules", "Webhooks", "Secrets"]);
  expect(view.getByText("1 failing job")).toBeTruthy();
  const failure = within(view.getByRole("region", { name: "Failures" }));
  for (const text of ["trace-j1", "2.5 s", "sync failed", "upstream said no", "line one", "{\"rows\":0}", "Retry with same input"]) expect(failure.getByText(text)).toBeTruthy();
  expect(within(view.getByRole("region", { name: "Recent activity" })).getByText("job-j0")).toBeTruthy();
});

test("the first unretried failure opens by default, even when a newer failure was already retried", async () => {
  const jobs = [job("j3", "failed", { retried_by: { id: "j4", status: "running" } }), job("j2", "failed")];
  serve((call) => route(call, () => Response.json(timeline({ jobs }))));
  const view = render(createElement(PageHealth, { pageId: "p1" }));
  const failure = within(await view.findByRole("region", { name: "Failures" }));
  expect(failure.getByText("job-j2").closest("details")!.open).toBe(true);
  expect(failure.getByText("job-j3").closest("details")!.open).toBe(false);
});

test("the failing count uses the server rule: a job fails when its newest finished run failed, not per failed run", async () => {
  // job-a: a queued retry, then three failed runs, the oldest succeeded; job-b: failed, then succeeded (newest first, as the server sends them)
  // the queued run is not finished, so job-a still fails
  const run = (id: string, name: string, status: string, ago: number) => job(id, status, { name, created_at: now - ago, updated_at: now - ago + 1 });
  const jobs = [run("a5", "job-a", "queued", 5), run("b2", "job-b", "succeeded", 10), run("a4", "job-a", "failed", 20), run("a3", "job-a", "failed", 30),
    run("b1", "job-b", "failed", 40), run("a2", "job-a", "failed", 50), run("a1", "job-a", "succeeded", 60)];
  serve((call) => route(call, () => Response.json(timeline({ jobs }))));
  const view = render(createElement(PageHealth, { pageId: "p1" }));
  const summary = await view.findByText(/failing|No failures/, { selector: ".health-summary" });
  expect(summary.textContent).toBe("1 failing job · 3 failed runs");
  const failed = within(view.getByRole("region", { name: "Failures" })).getAllByText("job-a");
  expect(failed.length).toBe(3);
  // job-b's old failure was fixed by its newer run: it is activity, not a failure
  expect(within(view.getByRole("region", { name: "Recent activity" })).getAllByText("job-b").length).toBe(2);
});

test("a page without schedules, webhooks, or secrets shows no admin sections", async () => {
  serve((call) => call.url.endsWith("/secrets") ? Response.json([]) : Response.json(timeline({ schedules: [], webhooks: [], jobs: [] })));
  const view = render(createElement(PageHealth, { pageId: "p1" }));
  await view.findByText("No failures");
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  expect(view.queryByText("Schedules")).toBeNull();
  expect(view.queryByText("Webhooks")).toBeNull();
  expect(view.queryByText("Secrets")).toBeNull();
});

test("retry posts once with the same input, shows the queued job, and reads health again", async () => {
  let retried = false;
  const calls = serve((call) => {
    if (call.url.endsWith("/retry")) { retried = true; return Response.json({ id: "j2", status: "queued", trace_id: "t", name: "job-j1" }); }
    // after the retry the server names it on the failed job
    return route(call, () => Response.json(retried ? timeline({ jobs: [job("j1", "failed", { retried_by: { id: "j2", status: "running" } })] }) : timeline()));
  });
  const view = render(createElement(PageHealth, { pageId: "p 1" }));
  fireEvent.click(await view.findByRole("button", { name: "Retry with same input" }));
  await view.findByText(/Retried with the same input as job/);
  expect(view.getByText("j2")).toBeTruthy();
  expect(view.queryByRole("button", { name: "Retry with same input" })).toBeNull();
  const writes = calls.filter((call) => call.method !== "GET");
  expect(writes).toEqual([{ url: "/api/pages/p%201/jobs/j1/retry", method: "POST", body: null }]);
  expect(retried).toBe(true);
  await waitFor(() => expect(view.getByText(/· running$/)).toBeTruthy());
  // the reread does not close the failure the reader has open
  expect(view.getByText(/Retried with the same input as job/).closest("details")!.open).toBe(true);
});

test("a failed retry keeps the button and says so", async () => {
  serve((call) => call.url.endsWith("/retry") ? Response.json({}, { status: 500 }) : route(call, () => Response.json(timeline())));
  const view = render(createElement(PageHealth, { pageId: "p1" }));
  fireEvent.click(await view.findByRole("button", { name: "Retry with same input" }));
  expect((await view.findByRole("alert")).textContent).toBe("Could not retry this job. Try again.");
  expect(view.getByRole("button", { name: "Retry with same input" })).toBeTruthy();
});

test("a failed refresh keeps the last good data on screen with a stale marker", async () => {
  let fail = false;
  const calls = serve((call) => call.url.endsWith("/retry") ? Response.json({ id: "j2", status: "queued" })
    : route(call, () => fail ? Response.json({}, { status: 503 }) : Response.json(timeline())));
  const view = render(createElement(PageHealth, { pageId: "p1" }));
  await view.findByText("1 failing job");
  fail = true;
  // a retry reads health again; that read fails
  fireEvent.click(view.getByRole("button", { name: "Retry with same input" }));
  expect((await view.findByText(/Could not refresh/)).textContent).toContain("Showing data from");
  expect(view.getByText("1 failing job")).toBeTruthy();
  expect(view.getByText("job-j0")).toBeTruthy();
  fail = false;
  fireEvent.click(view.getByRole("button", { name: "Retry" }));
  await act(async () => {});
  expect(view.queryByText(/Could not refresh/)).toBeNull();
  expect(calls.filter((call) => call.url.endsWith("/events")).length).toBe(3);
});

test("rotate asks first; Escape cancels without a write; the one-time bearer leaves the DOM on Hide and is never logged", async () => {
  const bearer = "ach_wh_SYNTHETICbearerSYNTHETICbearerSYNTHETIC1";
  const logs = (["log", "info", "warn", "error", "debug"] as const).map((name) => spyOn(console, name));
  try {
    const calls = serve((call) => call.url.endsWith("/rotate")
      ? Response.json({ name: "incoming", job: "job-j1", path: "/api/hooks/abc", enabled: true, last_received_at: null, bearer })
      : route(call, () => Response.json(timeline())));
    const view = render(createElement(PageHealth, { pageId: "p1" }));
    const opener = await view.findByRole("button", { name: "Rotate bearer" });
    fireEvent.click(opener);
    const ask = view.getByRole("group", { name: /Rotate the bearer\?/ });
    const confirm = within(ask).getByRole("button", { name: "Rotate bearer" });
    expect(document.activeElement).toBe(confirm);
    fireEvent.keyDown(confirm, { key: "Escape" });
    expect(view.queryByRole("group", { name: /Rotate the bearer\?/ })).toBeNull();
    expect(document.activeElement).toBe(opener);
    expect(calls.filter((call) => call.method === "POST")).toEqual([]);

    fireEvent.click(opener);
    fireEvent.click(within(view.getByRole("group", { name: /Rotate the bearer\?/ })).getByRole("button", { name: "Rotate bearer" }));
    const reveal = await view.findByRole("group", { name: "New bearer for incoming" });
    expect(reveal.textContent).toContain(bearer);
    expect(reveal.textContent).toContain("will not show it again");
    fireEvent.click(within(reveal).getByRole("button", { name: "Hide" }));
    expect(document.documentElement.outerHTML).not.toContain(bearer);
    expect(calls.filter((call) => call.method === "POST")).toEqual([{ url: "/api/pages/p1/webhooks/incoming/rotate", method: "POST", body: null }]);
    expect(calls.some((call) => call.url.includes(bearer))).toBe(false);
    expect(location.href).not.toContain(bearer);
    for (const spy of logs) expect(JSON.stringify(spy.mock.calls)).not.toContain(bearer);
  } finally {
    for (const spy of logs) spy.mockRestore();
  }
});

test("the bearer is gone when the panel unmounts without Hide", async () => {
  const bearer = "ach_wh_SYNTHETICunmountSYNTHETICunmountSYNTHET";
  serve((call) => call.url.endsWith("/rotate") ? Response.json({ bearer }) : route(call, () => Response.json(timeline({ webhooks: [{ name: "incoming", job: "j", path: "/api/hooks/abc", enabled: false, last_received_at: null }] }))));
  const view = render(createElement(PageHealth, { pageId: "p1" }));
  // a hook without a bearer has no senders: issuing one asks nothing
  fireEvent.click(await view.findByRole("button", { name: "Issue bearer" }));
  await view.findByText(bearer);
  view.unmount();
  expect(document.documentElement.outerHTML).not.toContain(bearer);
});

test("a secret value goes only in the PUT body and leaves the field; revoke asks first", async () => {
  const value = "synthetic-secret-value";
  let rows = secrets;
  const calls = serve((call) => {
    if (call.method === "PUT") { rows = [{ ...secrets[0]!, status: "granted" }]; return Response.json({}); }
    if (call.method === "DELETE") return Response.json({});
    return call.url.endsWith("/secrets") ? Response.json(rows) : Response.json(timeline());
  });
  const view = render(createElement(PageHealth, { pageId: "p1" }));
  fireEvent.click(await view.findByRole("button", { name: "Set value" }));
  const save = view.getByRole("button", { name: "Save and grant" });
  fireEvent.click(save);
  expect(view.getByText("Enter a value to save.")).toBeTruthy();
  const field = view.getByLabelText("Value for API_KEY") as HTMLInputElement;
  fireEvent.input(field, { target: { value } });
  fireEvent.click(view.getByRole("button", { name: "Save and grant" }));
  expect(field.value).toBe("");
  const secretsRegion = within(await view.findByRole("region", { name: "Secrets" }));
  await waitFor(() => expect(secretsRegion.getByRole("button", { name: "Revoke" })).toBeTruthy());
  expect(document.documentElement.outerHTML).not.toContain(value);
  expect(calls.filter((call) => call.method === "PUT")).toEqual([{ url: "/api/pages/p1/secrets/API_KEY", method: "PUT", body: JSON.stringify({ value }) }]);

  fireEvent.click(secretsRegion.getByRole("button", { name: "Revoke" }));
  const ask = view.getByRole("group", { name: /Revoke API_KEY\?/ });
  expect(calls.some((call) => call.method === "DELETE")).toBe(false);
  fireEvent.click(within(ask).getByRole("button", { name: "Revoke secret" }));
  await waitFor(() => expect(calls.filter((call) => call.method === "DELETE").map((call) => call.url)).toEqual(["/api/pages/p1/secrets/API_KEY"]));
});
