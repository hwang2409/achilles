import "../test-dom";
// @ts-expect-error Bun supplies this module at test time; the web project does not install Bun types.
import { afterAll, afterEach, expect, test } from "bun:test";
import { createRunStore } from "@fulcrum/core";
const { act, cleanup, render } = await import("@testing-library/react");
const { ReadOnlyTranscript } = await import("./ReadOnlyTranscript");

// happy-dom has no layout: give the virtual timeline's scroll box a viewport
const height = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get() { return this.matches('[data-part="timeline-scroll"]') ? 600 : height?.get?.call(this) ?? 0; } });
afterAll(() => { if (height) Object.defineProperty(HTMLElement.prototype, "clientHeight", height); else Reflect.deleteProperty(HTMLElement.prototype, "clientHeight"); });
afterEach(() => { cleanup(); document.body.replaceChildren(); });

// synthetic provider replies in the shape zeta stores a failed turn's message
const rateLimited = 'Anthropic HTTP 429: {"type":"error","error":{"type":"rate_limit_error","message":"synthetic limit"},"request_id":"req_synthetic"}; provider requested Retry-After of 60s';
const serverError = 'OpenAI HTTP 500: {"error":{"message":"synthetic failure","type":"server_error"}}';

async function errorRow(message: string, code = "backend_error") {
  const store = createRunStore((flush) => flush());
  store.dispatch({ type: "error", error: { code, message } });
  const ui = render(<div style={{ height: "600px", display: "flex" }}><ReadOnlyTranscript store={store} sessionId="s-1" cwd={null} /></div>);
  await act(async () => {});
  const row = ui.container.querySelector<HTMLElement>('[data-part="item"][data-kind="error"]')!;
  return { row, done: () => store.dispose() };
}

test.each([
  [rateLimited, "The model was rate-limited. Zeta stopped."],
  [serverError, "The model service returned an error."],
])("a model service's HTTP error reads as one plain line; the raw reply waits behind a closed Details", async (message: string, line: string) => {
  const { row, done } = await errorRow(message);
  try {
    const details = row.querySelector("details")!;
    expect(row.textContent!.startsWith(line)).toBe(true);
    expect([details.open, details.querySelector("summary")?.textContent, details.textContent!.includes(message)]).toEqual([false, "Details", true]);
    // closed: the visible text is the plain line and the toggle, no JSON or request id
    expect(row.textContent!.replace(details.textContent!, "")).toBe(line);
  } finally { done(); }
});

test("any other error keeps its own words", async () => {
  const { row, done } = await errorRow("synthetic tool crash");
  try {
    expect([row.textContent, row.querySelector("details")]).toEqual(["synthetic tool crash", null]);
  } finally { done(); }
});
