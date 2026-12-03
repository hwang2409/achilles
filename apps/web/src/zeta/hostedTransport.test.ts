import { expect, test } from "bun:test";
import { takeHostedTransport } from "./hostedTransport";

const fixed = "a".repeat(32);
const mark = (value: unknown) => {
  const meta = document.createElement("meta");
  meta.name = "achilles-zeta";
  meta.content = JSON.stringify(value);
  document.head.append(meta);
  return meta;
};

test("takes only the exact hosted bootstrap shape and removes it", () => {
  expect(takeHostedTransport()).toBeUndefined();
  const meta = mark({ transport: "hosted", fixed_session_id: fixed });
  expect(takeHostedTransport()?.fixedSessionId).toBe(fixed);
  expect(meta.isConnected).toBe(false);
  for (const value of [null, {}, { transport: "direct", fixed_session_id: fixed },
    { transport: "hosted", fixed_session_id: "bad" }, { transport: "hosted", fixed_session_id: fixed, url: "private" }]) {
    const invalid = mark(value);
    expect(takeHostedTransport()?.fixedSessionId).toBeNull();
    expect(invalid.isConnected).toBe(false);
  }
});
