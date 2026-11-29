// @ts-expect-error Bun supplies this module at test time; the web project does not install Bun types.
import { expect, test } from "bun:test";
import { canonicalPath, matchSurfaceRoute } from "./routes";

const session = "0123456789abcdef0123456789abcdef";

// every old Settings address takes its new one, with the rest of the path kept; a current address is left alone
test.each([
  ["/accounts", "", "/settings/accounts"],
  ["/accounts/", "", "/settings/accounts"],
  ["/connections", "", "/settings/connections"],
  ["/connections/user/user", "", "/settings/connections/user/user"],
  ["/connections/project/", "", "/settings/connections/project/"],
  [`/telemetry/sessions/${session}`, "", `/settings/telemetry/sessions/${session}`],
  ["/telemetry", "#x", "/settings/telemetry#x"],
  ["/settings", "#telemetry", "/settings/telemetry"],
  ["/settings", "#browser", "/settings"],
  ["/settings", "#zeta-defaults", "/settings"],
  ["/settings", "", null],
  ["/settings/accounts", "", null],
  ["/chats", "", null],
  ["/accountsx", "", null],
  ["/settings/", "", "/settings"],
  ["/settings/", "#telemetry", "/settings/telemetry"],
  ["/settings/accounts/", "#x", "/settings/accounts#x"],
  ["/chats/", "", "/chats"],
  ["/settings/telemetry/", "", null],
  ["/settings/foo", "", "/settings"],
  ["/settings/foo/bar", "#x", "/settings"],
  ["/settings/accounts/foo", "", "/settings"],
  ["/settings/connections/user", "", null],
] as const)("%s%s -> %s", (pathname, hash, next) => {
  expect(canonicalPath(pathname, hash)).toBe(next);
});

test("each Settings page has its own route under /settings; the old addresses match no place", () => {
  expect(["/settings", "/settings/accounts", "/settings/connections/user/user", `/settings/telemetry/sessions/${session}`].map((path) => matchSurfaceRoute(path)?.id))
    .toEqual(["settings", "accounts", "connections", "telemetry"]);
  expect(["/accounts", "/connections", "/telemetry"].map((path) => matchSurfaceRoute(path)?.id)).toEqual([undefined, undefined, undefined]);
});
