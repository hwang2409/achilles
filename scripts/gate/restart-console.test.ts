import { expect, test } from "bun:test";
import { isRestartConsoleError } from "./restart-console";

const origin = "https://achilles.example";
const refused = "Failed to load resource: net::ERR_CONNECTION_REFUSED";
const api = `${origin}/api/chats?limit=50&archived=1`;

test.each([
  ["same-origin API during restart", true, refused, api, true],
  ["outside restart", false, refused, api, false],
  ["another origin", true, refused, "https://other.example/api/chats", false],
  ["non-API path", true, refused, `${origin}/assets/app.js`, false],
  ["API lookalike path", true, refused, `${origin}/api-other/chats`, false],
  ["missing location", true, refused, "", false],
  ["another network error", true, "Failed to load resource: net::ERR_CONNECTION_RESET", api, false],
  ["application error", true, "TypeError: connection refused", api, false],
  ["prefixed message", true, `Error: ${refused}`, api, false],
  ["suffixed token", true, `${refused}_OTHER`, api, false],
  ["appended error line", true, `${refused}\nTypeError: unexpected response`, api, false],
] as const)("restart console allowance: %s", (_name, restarting, text, url, allowed) => {
  expect(isRestartConsoleError(restarting, text, url, origin)).toBe(allowed);
});
