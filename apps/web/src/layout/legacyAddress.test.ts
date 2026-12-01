import { describe, expect, test } from "bun:test";
import { legacyAddress } from "./legacyAddress";

const pages: Record<string, string> = { "/api/pages/reading-list": "a1b2", "/api/pages/team/notes": "c3d4" };
function lookup() {
  const asked: string[] = [];
  const fetcher = (async (input: string) => {
    asked.push(input);
    if (input === "/api/pages/down") throw new TypeError("network");
    if (input === "/api/pages/odd") return Response.json({ name: "odd" });
    if (input === "/api/pages/hung") return new Promise<Response>(() => {});
    const id = pages[input];
    return id ? Response.json({ id }) : new Response("page not found", { status: 404 });
  }) as unknown as typeof fetch;
  return { asked, fetcher };
}
const at = (address: string) => { const url = new URL(address, "http://app.test"); return { pathname: url.pathname, search: url.search }; };

describe("legacyAddress", () => {
  test.each([
    // rule 1: the old chat query names the exact chat, on any path
    ["/?chat=s-1", "/chats/s-1"],
    ["/chats?chat=s-1", "/chats/s-1"],
    ["/reading-list?chat=s%201&theme=dark", "/chats/s%201"],
    // a malformed id decodes leniently to an id no chat has: the chat view says it is missing
    ["/?chat=%E0%A4%A", "/chats/%EF%BF%BD%25A"],
    // rule 2
    ["/pages/health/a1b2", "/pages/a1b2"],
    ["/pages/health/%E0%A4%A", "/"],
    // rule 3
    ["/create", "/pages/new"],
    ["/create/", "/pages/new"],
    ["/chats", "/"],
    // rule 4
    ["/settings/accounts", "/settings#accounts"],
    ["/accounts", "/settings#accounts"],
    ["/settings/general", "/settings"],
    ["/connections/github", "/settings"],
    ["/telemetry", "/settings"],
    // rule 5
    ["/agents/x", "/"],
    ["/sessions", "/"],
    ["/projects/p", "/"],
    ["/skills", "/"],
    ["/agent-profiles", "/"],
    ["/mcp/servers", "/"],
    // malformed percent-encoding on an unknown path: home, with no lookup
    ["/%E0%A4%A", "/"],
  ])("%s -> %s with no lookup", (address, expected) => {
    const { asked, fetcher } = lookup();
    expect(legacyAddress(at(address), fetcher)).toBe(expected);
    expect(asked).toEqual([]);
  });

  test.each([
    ["/", null],
    ["/?theme=dark", null],
    ["/chats/new", null],
    ["/chats/s-1", null],
    ["/pages/a1b2", null],
    ["/pages/new", null],
    ["/pages/archived", null],
    ["/settings", null],
    ["/settings?from=%2Fchats%2Fs-1", null],
  ])("current address %s is left as is, with no lookup", (address, expected) => {
    const { asked, fetcher } = lookup();
    expect(legacyAddress(at(address), fetcher)).toBe(expected);
    expect(asked).toEqual([]);
  });

  // rule 6: any other path may be an old page route
  test.each([
    ["/reading-list", "/pages/a1b2", "/api/pages/reading-list"],
    ["/team/notes?theme=dark", "/pages/c3d4", "/api/pages/team/notes"],
    ["/gone", "/", "/api/pages/gone"],
    ["/down", "/", "/api/pages/down"],
    // a 200 answer with no string page id
    ["/odd", "/", "/api/pages/odd"],
    // a lookup that never answers goes home after the timeout
    ["/hung", "/", "/api/pages/hung"],
  ])("%s resolves to %s through one lookup", async (address, expected, request) => {
    const { asked, fetcher } = lookup();
    expect(await legacyAddress(at(address), fetcher, 20)).toBe(expected);
    expect(asked).toEqual([request]);
  });
});
