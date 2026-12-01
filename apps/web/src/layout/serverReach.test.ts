import { describe, expect, test } from "bun:test";
import { createServerReach } from "./serverReach";

function harness(answers: (number | "down")[]) {
  const timers: (() => void)[] = [];
  const clock = { setTimeout: (callback: () => void) => timers.push(callback), clearTimeout: () => { timers.length = 0; } } as never;
  const fetcher = async () => {
    const answer = answers.shift() ?? 200;
    if (answer === "down") throw new TypeError("Failed to fetch");
    return new Response(null, { status: answer });
  };
  const reach = createServerReach({ fetcher, clock, hidden: () => false });
  // run the one pending poll and let its request settle
  const tick = async () => { timers.shift()?.(); await new Promise((resolve) => setTimeout(resolve, 0)); };
  return { reach, tick, timers };
}

describe("createServerReach", () => {
  test("a refused request or a proxy 502-504 is unreachable; any other answer, even an error status, is reachable", async () => {
    const { reach, tick } = harness([200, "down", 503, 401, 502]);
    const seen: boolean[] = [];
    const stop = reach.subscribe(() => seen.push(reach.getSnapshot()));
    expect(reach.getSnapshot()).toBe(true);
    for (let i = 0; i < 5; i++) await tick();
    // 200 changes nothing; down -> false; 503 stays false; 401 -> true; 502 -> false
    expect(seen).toEqual([false, true, false]);
    stop();
  });

  test("polls only while someone listens", async () => {
    const { reach, tick, timers } = harness(["down"]);
    const stop = reach.subscribe(() => {});
    expect(timers.length).toBe(1);
    stop();
    expect(timers.length).toBe(0);
    await tick();
    expect(reach.getSnapshot()).toBe(true);
  });
});
